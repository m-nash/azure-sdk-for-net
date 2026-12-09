// Collects the pr-re-review workflow's own AI-credit (AIC) accounting. Every run's activation job logs the AIC of each
// run in the previous 24 hours, so reading the latest run's activation log in every 12-hour block covers each run,
// usually twice. Runs no log covered (nothing ran for a day after them, e.g. over a weekend) are read from their own
// usage artifact instead. Writes runs/prReReview-aic.json:
// { scans: { <runId>: { at, runs, limit, windowTotal } | { at, error } }, runs: { <runId>: { aic, reason, assumed, scannedAt } },
//   unavailable: { <runId>: reason } }.
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync, existsSync, rmSync, mkdirSync } from "node:fs";
import { rest, stats } from "../github.mjs";
import { repoPaths, repoInfo, readJson, writeJson, loadConfig, DATA } from "../store.mjs";
import { jobLog } from "./runs.mjs";
import { parseAicLog, mergeAic, aicFromUsage } from "../analysis/aic.mjs";

const RAN = new Set(["success", "failure"]);
const SPENT = new Set(["success", "failure", "cancelled", "timed_out"]);

/** AI credits from a run's usage artifact; 0 when the run has no artifacts (its agent never ran); null when unknown. */
async function usageAic(repo, run) {
  const arts = (await rest(`/repos/${repo.full}/actions/runs/${run.id}/artifacts?per_page=100`))?.artifacts ?? [];
  const usage = arts.find((a) => a.name === "usage");
  if (!arts.length) return { aic: 0, reason: "no artifacts (agent never ran)" };
  if (!usage) return { unavailable: "no usage artifact" };
  if (usage.expired) return { unavailable: "usage artifact expired" };
  const dir = join(DATA, "tmp", `usage-${run.id}`);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  try {
    execFileSync("gh", ["run", "download", String(run.id), "--repo", repo.full, "-n", "usage", "-D", dir], { stdio: "ignore" });
    const components = {};
    for (const c of readdirSync(dir)) {
      const f = join(dir, c, "token_usage.jsonl");
      if (existsSync(f)) components[c] = readFileSync(f, "utf8");
    }
    return { aic: aicFromUsage(components), reason: "usage artifact" };
  } catch (e) {
    return { unavailable: `usage download failed: ${e.message.slice(0, 80)}` };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export async function collectAic({ repoKey, log = console.log }) {
  const repo = repoInfo(loadConfig(), repoKey);
  if (!repo.workflows.prReReview) return;
  const p = repoPaths(repoKey);
  const base = `/repos/${repo.full}`;
  const runs = readJson(join(p.runs, "prReReview.json"), []);
  const jobsCache = readJson(join(p.runs, "prReReview-jobs.json"), {});
  const outPath = join(p.runs, "prReReview-aic.json");
  const out = readJson(outPath, { scans: {}, runs: {} });
  const latest = new Map();
  for (const r of runs) {
    if (!RAN.has(r.conclusion) || r.event === "workflow_dispatch") continue;
    const block = `${r.created_at.slice(0, 10)}${r.created_at.slice(11, 13) < "12" ? "am" : "pm"}`;
    if (!latest.has(block) || latest.get(block).created_at < r.created_at) latest.set(block, r);
  }
  const todo = [...latest.values()].filter((r) => !out.scans[r.id]).sort((a, b) => a.created_at.localeCompare(b.created_at));
  log(`${repoKey}/prReReview AIC: ${latest.size} 12-hour blocks, ${todo.length} activation logs to read`);
  let n = 0;
  for (const r of todo) {
    const activation = (jobs) => jobs?.find((j) => j.name === "activation" && (j.attempt ?? j.run_attempt) === r.run_attempt);
    const jobId = activation(jobsCache[r.id]?.jobs)?.id
      ?? activation((await rest(`${base}/actions/runs/${r.id}/jobs?filter=all&per_page=100`))?.jobs)?.id;
    if (!jobId) { out.scans[r.id] = { at: r.created_at, error: "no activation job" }; continue; }
    const scan = parseAicLog(await jobLog(base, jobId));
    mergeAic(out.runs, scan, r.created_at);
    out.scans[r.id] = { at: r.created_at, runs: Object.keys(scan.runs).length, limit: scan.limit, windowTotal: scan.windowTotal };
    if (++n % 20 === 0) {
      writeJson(outPath, out);
      log(`  ${repoKey}/prReReview AIC: read ${n}/${todo.length}`);
    }
  }
  writeJson(outPath, out);
  log(`${repoKey}/prReReview AIC: ${Object.keys(out.runs).length} runs with AIC (REST calls so far ${stats.rest})`);

  // Finished runs no activation log covered, and runs the guardrail could only assume the cap for, are read from their
  // own usage artifact. Recent runs are left for the next scans, which will still see them.
  out.unavailable ??= {};
  const settled = new Date(Date.now() - 36 * 3600e3).toISOString();
  const gaps = runs.filter((r) => SPENT.has(r.conclusion) && (!out.runs[r.id] || out.runs[r.id].assumed) && !out.unavailable[r.id] && r.updated_at < settled);
  for (const r of gaps) {
    const res = await usageAic(repo, r);
    if (res.unavailable) out.unavailable[r.id] = res.unavailable;
    else out.runs[r.id] = { aic: res.aic, reason: out.runs[r.id]?.assumed ? `${res.reason} (guardrail assumed the cap)` : res.reason, assumed: false, scannedAt: new Date().toISOString() };
  }
  writeJson(outPath, out);
  if (gaps.length) log(`${repoKey}/prReReview AIC: measured ${gaps.length - gaps.filter((r) => out.unavailable[r.id]).length} of ${gaps.length} uncovered or assumed runs from usage artifacts`);
}
