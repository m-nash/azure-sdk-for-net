// Lists runs for a repo's review workflows in config.json, then caches job/step data and condensed log evidence
// (size-gate notices, AI-credit messages, failed-step error context) needed to classify each run's outcome.
import { join } from "node:path";
import { rest, stats, iso } from "../github.mjs";
import { repoPaths, repoInfo, readJson, writeJson, loadConfig } from "../store.mjs";

const FAILED = new Set(["failure", "timed_out", "startup_failure"]);

const pick = (r) => ({
  id: r.id, run_attempt: r.run_attempt, event: r.event, status: r.status, conclusion: r.conclusion,
  created_at: r.created_at, updated_at: r.updated_at, run_started_at: r.run_started_at,
  head_branch: r.head_branch, head_sha: r.head_sha, display_title: r.display_title,
  actor: r.actor?.login, triggering_actor: r.triggering_actor?.login,
  pull_requests: (r.pull_requests ?? []).map((p) => p.number), html_url: r.html_url,
});

// The runs endpoint caps filtered queries at 1,000 results, so any window that exceeds it is split.
async function fetchWindow(base, wfId, from, to, acc) {
  const range = `${iso(from)}..${iso(to)}`;
  const url = (page) => `${base}/actions/workflows/${wfId}/runs?per_page=100&page=${page}&created=${encodeURIComponent(range)}`;
  const first = await rest(url(1));
  if (first.total_count > 1000) {
    const mid = new Date(Math.floor((from.getTime() + to.getTime()) / 2000) * 1000);
    await fetchWindow(base, wfId, from, mid, acc);
    await fetchWindow(base, wfId, new Date(mid.getTime() + 1000), to, acc);
    return;
  }
  for (const r of first.workflow_runs) acc.set(r.id, pick(r));
  for (let p = 2; p <= Math.ceil(first.total_count / 100); p++)
    for (const r of (await rest(url(p))).workflow_runs) acc.set(r.id, pick(r));
}

async function listRuns(base, wf) {
  const acc = new Map();
  const now = new Date();
  for (let s = new Date(wf.since); s < now; s = new Date(s.getTime() + 7 * 864e5)) {
    await fetchWindow(base, wf.id, s, new Date(Math.min(s.getTime() + 7 * 864e5 - 1000, now.getTime())), acc);
  }
  return [...acc.values()].sort((a, b) => a.created_at.localeCompare(b.created_at));
}

const stripAnsi = (s) => s.replace(/\x1b\[[0-9;]*[A-Za-z]/g, "");
// Drops ##[group]...##[endgroup] blocks (echoed scripts and env) so only the step's real output remains.
export function outputLines(log) {
  const out = [];
  let inGroup = false;
  for (const raw of stripAnsi(log).split(/\r?\n/)) {
    const line = raw.replace(/^\d{4}-\d\d-\d\dT[\d:.]+Z\s?/, "");
    if (line.startsWith("##[group]")) { inGroup = true; continue; }
    if (line.startsWith("##[endgroup]")) { inGroup = false; continue; }
    if (!inGroup) out.push(line);
  }
  return out;
}
export function errorContext(log) {
  const lines = outputLines(log);
  const ctx = [];
  lines.forEach((l, i) => {
    if (!l.startsWith("##[error]")) return;
    const before = lines.slice(Math.max(0, i - 12), i).filter((x) => x.trim());
    ctx.push({ error: l.slice(9, 600), before: before.map((x) => x.slice(0, 400)) });
  });
  return ctx.slice(0, 5);
}
export const jobLog = async (base, jobId) => (await rest(`${base}/actions/jobs/${jobId}/logs`, { raw: true })) ?? "";

/** Collects runs, jobs and log evidence for a repo's workflows in config.repos[repoKey].workflows (all by default). */
export async function collectRuns({ repoKey, keys = null, log = console.log }) {
  const cfg = loadConfig();
  const repo = repoInfo(cfg, repoKey);
  const p = repoPaths(repoKey);
  const base = `/repos/${repo.owner}/${repo.name}`;
  for (const key of keys ?? Object.keys(repo.workflows)) {
    const wf = repo.workflows[key];
    if (!wf) continue;
    const runsPath = join(p.runs, `${key}.json`);
    const jobsPath = join(p.runs, `${key}-jobs.json`);
    const evPath = join(p.runs, `${key}-evidence.json`);
    const runs = await listRuns(base, wf);
    writeJson(runsPath, runs);
    const jobs = readJson(jobsPath, {});
    const evidence = readJson(evPath, {});
    const isReReview = key === "prReReview";
    const isGhAw = isReReview || key === "provisioningReview";

    // gh-aw runs need jobs for every executed run because an exit-early hides inside a green run; Copilot runs only when not green.
    const needJobs = runs.filter((r) => r.status === "completed" && !["skipped", "action_required"].includes(r.conclusion) &&
      (isGhAw || r.conclusion !== "success") && jobs[r.id]?.attempt !== r.run_attempt);
    log(`${repoKey}/${key}: ${runs.length} runs; fetching jobs for ${needJobs.length}`);
    let n = 0;
    for (const r of needJobs) {
      const all = [];
      for (let page = 1; ; page++) {
        const d = await rest(`${base}/actions/runs/${r.id}/jobs?filter=all&per_page=100&page=${page}`);
        if (!d) break;
        for (const j of d.jobs)
          all.push({ id: j.id, name: j.name, attempt: j.run_attempt, conclusion: j.conclusion, started_at: j.started_at,
            completed_at: j.completed_at, steps: (j.steps ?? []).filter((s) => s.conclusion && s.conclusion !== "skipped")
              .map((s) => ({ name: s.name, conclusion: s.conclusion })) });
        if (page * 100 >= d.total_count) break;
      }
      jobs[r.id] = { attempt: r.run_attempt, jobs: all };
      if (++n % 50 === 0) { writeJson(jobsPath, jobs); log(`  ${repoKey}/${key} jobs ${n}/${needJobs.length}`); }
    }
    writeJson(jobsPath, jobs);

    let m = 0;
    for (const r of runs) {
      const entry = jobs[r.id];
      if (!entry || evidence[r.id]?.attempt === r.run_attempt) continue;
      const latest = entry.jobs.filter((j) => j.attempt === r.run_attempt);
      const byName = Object.fromEntries(latest.map((j) => [j.name, j]));
      const ev = { attempt: r.run_attempt };
      if (isReReview && byName.agent?.conclusion === "skipped" && r.conclusion !== "skipped") {
        if (byName.size_gate?.conclusion === "success") {
          const notice = outputLines(await jobLog(base, byName.size_gate.id)).find((l) => /Skipping the re-review/i.test(l));
          if (notice) ev.sizeGate = notice.replace(/^##\[notice\]/, "");
        }
        if (!ev.sizeGate && byName.activation?.conclusion === "success") {
          ev.activation = outputLines(await jobLog(base, byName.activation.id))
            .filter((l) => /exceed|over the (daily )?limit|guardrail (blocked|tripped)|skipping agent|##\[(warning|notice|error)\]/i.test(l)).slice(0, 8);
        }
      }
      const failedJobs = latest.filter((j) => FAILED.has(j.conclusion));
      if (failedJobs.length) {
        ev.failures = [];
        for (const j of failedJobs.slice(0, 3))
          ev.failures.push({ job: j.name, step: j.steps.find((s) => s.conclusion === "failure")?.name ?? null, context: errorContext(await jobLog(base, j.id)) });
      }
      evidence[r.id] = ev;
      if (++m % 100 === 0) writeJson(evPath, evidence);
    }
    writeJson(evPath, evidence);
    log(`${repoKey}/${key}: done (REST calls so far ${stats.rest})`);
  }
}

/** PR numbers targeted by a repo's re-review runs that have no cached PR file (e.g. PRs created before the window). */
export function prsReferencedByRuns(repoKey, existing) {
  const runs = readJson(join(repoPaths(repoKey).runs, "prReReview.json"), []);
  const nums = new Set();
  for (const r of runs) {
    if (["skipped", "action_required"].includes(r.conclusion) || r.event === "workflow_dispatch") continue;
    const n = Number(/PR #(\d+)/.exec(r.display_title)?.[1] ?? r.pull_requests?.[0] ?? 0);
    if (n && !existing(n)) nums.add(n);
  }
  return [...nums].sort((a, b) => a - b);
}
