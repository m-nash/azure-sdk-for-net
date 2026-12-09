// Builds the combined dataset (PRs, review threads, runs for every repo in config.repos) from the raw collector cache
// and writes data/dataset.json.
import { readdirSync, existsSync, statSync } from "node:fs";
import { join } from "node:path";
import { repoPaths, repoInfo, paths, readJson, writeJson, loadConfig } from "../store.mjs";
import {
  actorClass, ghawWorkflow, isAuto, isHuman, reviewerKind, agentName, weekOf, severityOf, ruleOf, libraryType,
  replySignals, threadOutcome, markDuplicates, classifyReReviewRuns, classifySimpleRuns, TAG_LINE, COMMAND_RE,
} from "./classify.mjs";
import { reviewComments, trackFindings, objectChanged } from "./conversation.mjs";

const lineOf = (t) => t.line ?? t.originalLine ?? t.startLine ?? t.originalStartLine ?? null;
const COULD_NOT_REVIEW = /wasn't able to review|was unable to review|could not review|couldn't review|unable to review/i;

/** Normalizes one raw PR into a PR record plus its thread records; `publishedRunIds` collects gh-aw review run ids. */
export function normalizePr(pr, { repoKey, fileChanges, publishedRunIds }) {
  for (const k of ["files", "reviews", "reviewThreads", "comments", "commits", "timelineItems"]) pr[k] ??= { nodes: [] };
  const prAuthor = pr.author?.login ?? null;
  const state = pr.mergedAt ? "merged" : pr.state === "CLOSED" ? "closed" : "open";
  const reviewsById = new Map(pr.reviews.nodes.map((r) => [r.databaseId, r]));
  const lib = libraryType(pr.files.nodes);
  // comments: review comments by kind (agent findings; human and copilot comments from people other than the author).
  const rec = {
    repo: repoKey, number: pr.number, url: pr.url, title: pr.title, createdAt: pr.createdAt, mergedAt: pr.mergedAt,
    closedAt: pr.closedAt, state, authorKind: isHuman(actorClass(pr.author)) ? "human" : "bot", author: prAuthor, lib,
    changedFiles: pr.changedFiles, additions: pr.additions, deletions: pr.deletions,
    comments: { agent: 0, human: 0, copilot: 0 }, agentComments: {}, firstPassReviews: 0, firstPassCouldNotReview: 0,
    reReviews: 0, reviewers: 0,
  };
  const reviewers = new Set();
  const person = (aiAssisted) => { rec.comments[aiAssisted ? "copilot" : "human"]++; };

  for (const r of pr.reviews.nodes) {
    const cls = actorClass(r.author, r.body, r.body);
    if (isAuto(cls)) {
      const runId = /\bid:\s*(\d{6,})/.exec(r.body ?? "")?.[1] ?? /actions\/runs\/(\d+)/.exec(r.body ?? "")?.[1];
      if (runId && ghawWorkflow(r.body)) publishedRunIds.add(runId);
      if (cls === "auto:copilot") {
        rec.firstPassReviews++;
        if (COULD_NOT_REVIEW.test(r.body ?? "")) rec.firstPassCouldNotReview++;
      }
      if (cls === "auto:re-review" && (r.body ?? "").trim()) rec.reReviews++;
    } else if (isHuman(cls) && r.author?.login !== prAuthor && r.submittedAt) {
      reviewers.add(r.author.login);
      const body = (r.body ?? "").trim();
      if (body && !COMMAND_RE.test(body)) person(TAG_LINE.test(body));
    }
  }
  for (const c of pr.comments.nodes) {
    const body = (c.body ?? "").trim();
    if (isHuman(actorClass(c.author, c.body)) && c.author?.login !== prAuthor && body && !COMMAND_RE.test(body)) {
      reviewers.add(c.author.login);
      person(TAG_LINE.test(body));
    }
  }

  const threads = [];
  for (const t of pr.reviewThreads.nodes) {
    const cs = t.comments.nodes;
    if (!cs.length) continue;
    const root = cs[0];
    const rootClass = actorClass(root.author, root.body, reviewsById.get(root.pullRequestReview?.databaseId)?.body);
    const replies = cs.slice(1).map((c) => ({ cls: actorClass(c.author, c.body, reviewsById.get(c.pullRequestReview?.databaseId)?.body), body: c.body ?? "" }));
    const signals = replySignals(replies);
    const postedAfterMerge = !!pr.mergedAt && root.createdAt > pr.mergedAt;
    const { outcome, why } = threadOutcome({ prState: state, isResolved: t.isResolved, isOutdated: t.isOutdated, signals, fileChange: fileChanges[root.databaseId], postedAfterMerge });
    const thumbs = (root.reactionGroups ?? []).reduce((a, g) => {
      if (g.content === "THUMBS_UP") a.up += g.reactors.totalCount;
      if (g.content === "THUMBS_DOWN") a.down += g.reactors.totalCount;
      return a;
    }, { up: 0, down: 0 });
    const rootIsPrAuthor = root.author?.login === prAuthor;
    const aiAssisted = isHuman(rootClass) && TAG_LINE.test(root.body ?? "");
    const thread = {
      repo: repoKey, pr: pr.number, url: `${pr.url}#discussion_r${root.databaseId}`, path: t.path, line: lineOf(t), prState: state,
      prMergedAt: pr.mergedAt, at: root.createdAt, week: weekOf(root.createdAt), lib, prAuthorKind: rec.authorKind,
      kind: reviewerKind(rootClass, aiAssisted), agent: isAuto(rootClass) ? agentName(rootClass) : null,
      rootClass, rootIsPrAuthor, aiAssisted,
      severity: severityOf(root.body), rule: ruleOf(root.body), isResolved: t.isResolved, isOutdated: t.isOutdated,
      resolvedBy: t.resolvedBy ? actorClass(t.resolvedBy) : null, ...signals, thumbsUp: thumbs.up, thumbsDown: thumbs.down,
      outcome, why, body: root.body ?? "",
    };
    threads.push(thread);
    if (isAuto(rootClass)) {
      rec.comments.agent++;
      rec.agentComments[thread.agent] = (rec.agentComments[thread.agent] ?? 0) + 1;
    } else if (isHuman(rootClass) && !rootIsPrAuthor) {
      reviewers.add(root.author.login);
      person(aiAssisted);
    }
  }
  markDuplicates(threads);
  for (const t of threads) t.bodyStart = t.body.replace(/<!--[\s\S]*?-->/g, " ").replace(/\s+/g, " ").trim().slice(0, 240);
  rec.reviewers = reviewers.size;
  return { rec, threads };
}

function loadRuns(dir, key) {
  const f = join(dir, `${key}.json`);
  if (!existsSync(f)) return null;
  return { runs: readJson(f, []), jobs: readJson(join(dir, `${key}-jobs.json`), {}), evidence: readJson(join(dir, `${key}-evidence.json`), {}) };
}

/** Findings from review agents that post PR conversation comments, each tracked to fixed / not fixed / unknown. */
function conversationFindings(raw, rec, info, convo) {
  const rc = reviewComments(raw, info.conversationReviewers, info.full);
  rec.reviewComments = rc.length;
  if (!rc.length) return [];
  const comments = rc.map(({ c, workflow, parsed }) => ({
    id: c.databaseId, url: `${raw.url}#issuecomment-${c.databaseId}`, at: c.createdAt, workflow, parsed,
    reviewedSha: convo.comments[c.databaseId]?.reviewedSha ?? parsed.reviewedSha,
  }));
  const fileChanged = (comment, file) => objectChanged(convo.objects, comment.reviewedSha, raw.headRefOid, file);
  return trackFindings(comments, { prState: rec.state, finalHead: raw.headRefOid, fileChanged }).map((f) => ({
    repo: rec.repo, pr: rec.number, prState: rec.state, prMergedAt: rec.mergedAt, lib: rec.lib, prAuthorKind: rec.authorKind,
    workflow: rc[0].workflow, ...f, text: f.text.slice(0, 300),
  }));
}

/** One repo's PR records, threads, conversation findings and classified runs. */
function buildRepo(cfg, repoKey) {
  const p = repoPaths(repoKey);
  const info = repoInfo(cfg, repoKey);
  const fileChanges = readJson(p.fileChanges, {});
  const convo = readJson(p.conversationReviews, { comments: {}, objects: {} });
  const publishedRunIds = new Set();
  const prs = [];
  const threads = [];
  const findings = [];
  if (existsSync(p.prs)) {
    for (const f of readdirSync(p.prs).filter((x) => x.endsWith(".json"))) {
      const raw = readJson(join(p.prs, f), null);
      if (!raw?.number) continue;
      const { rec, threads: ts } = normalizePr(raw, { repoKey, fileChanges, publishedRunIds });
      if (info.conversationReviewers.length) findings.push(...conversationFindings(raw, rec, info, convo));
      prs.push(rec);
      for (const t of ts) if (t.at >= cfg.windowStart && t.kind && (t.kind === "agent" || !t.rootIsPrAuthor)) {
        delete t.body;
        threads.push(t);
      }
    }
  }
  const knownPrs = new Set(prs.map((x) => x.number));
  const wf = cfg.repos[repoKey].workflows ?? {};
  const rr = wf.prReReview ? loadRuns(p.runs, "prReReview") : null;
  const simple = (keys) => keys.filter((k) => wf[k]).flatMap((k) => {
    const d = loadRuns(p.runs, k);
    return d ? classifySimpleRuns(d, { label: wf[k].name }) : [];
  });
  // AI credits the workflow's daily guardrail accounted for each run, and the daily limit it enforced over time. Runs
  // that never started (draft skips, awaiting fork approval) ran no jobs, so they cost nothing.
  const aic = readJson(join(p.runs, "prReReview-aic.json"), { scans: {}, runs: {} });
  const withAic = (r) => ({ ...r, aic: aic.runs[r.id]?.aic ?? (r.outcome === "not-run" ? 0 : null), aicAssumed: !!aic.runs[r.id]?.assumed });
  const runs = {
    reReview: rr ? classifyReReviewRuns(rr, { publishedRunIds, knownPrs }).map(withAic) : [],
    firstPass: simple(["copilotCodeReview", "copilotAgentReview"]),
    provisioning: simple(["provisioningReview"]),
    aicLimits: Object.values(aic.scans).filter((x) => x.limit).map((x) => ({ at: x.at, limit: x.limit })).sort((a, b) => a.at.localeCompare(b.at)),
  };
  return { prs, threads, findings, runs };
}

/** When a repo's data was last collected: its newest PR index or run list (job, evidence and enrichment files don't count). */
function collectedAt(p) {
  const runs = existsSync(p.runs)
    ? readdirSync(p.runs).filter((x) => x.endsWith(".json") && !/-(jobs|evidence|aic)\.json$/.test(x)).map((x) => join(p.runs, x))
    : [];
  const files = [p.prIndex, ...runs].filter((f) => existsSync(f));
  return files.length ? new Date(Math.max(...files.map((f) => statSync(f).mtimeMs))).toISOString() : null;
}

export function buildDataset({ log = console.log } = {}) {
  const cfg = loadConfig();
  const dataset = {
    generatedAt: new Date().toISOString(), windowStart: cfg.windowStart, timeModel: cfg.timeModel,
    repos: Object.entries(cfg.repos).map(([key, r]) => ({ key, label: r.label, repo: r.repo, note: r.note ?? "",
      conversationReviewers: r.conversationReviewers ?? [], reReview: !!r.workflows?.prReReview, collectedAt: collectedAt(repoPaths(key)) })),
    prs: [], threads: [], findings: [], runs: {},
  };
  // Ranges end where every repo still has data: the least recently collected repo's collection time.
  dataset.collectedAt = dataset.repos.map((r) => r.collectedAt).filter(Boolean).sort()[0] ?? dataset.generatedAt;
  for (const key of Object.keys(cfg.repos)) {
    const { prs, threads, findings, runs } = buildRepo(cfg, key);
    dataset.prs.push(...prs.sort((a, b) => a.number - b.number));
    dataset.threads.push(...threads);
    dataset.findings.push(...findings);
    dataset.runs[key] = runs;
    log(`${key}: ${prs.length} PRs, ${threads.length} threads, ${findings.length} conversation findings, runs re-review ${runs.reReview.length} / first-pass ${runs.firstPass.length} / provisioning ${runs.provisioning.length}`);
  }
  writeJson(paths.dataset, dataset);
  return dataset;
}
