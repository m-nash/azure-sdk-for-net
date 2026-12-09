// Aggregates the dataset for two dashboards over PRs merged in a date range: the cross-language comparison (common
// themes: first-pass agent, human vs agent comments, conversation-comment findings) and the .NET pr-re-review view.
// Vocabulary: "agent" = automation; "human" = a person's own comment; "copilot" = a person's comment posted with a
// Copilot tag line (human + agent).
import { weekOf, DECIDED } from "./classify.mjs";

const DAY = 864e5;
const KINDS = ["agent", "human", "copilot"];
const OUTCOMES = ["fixed", "deferred", "dismissed"];
const COUNTED = new Set(["success", "exit-early", "failed"]);

export const DEFAULT_FILTERS = { repo: "net", lib: "", author: "", days: 30 };

const ratio = (a, b) => (b ? a / b : null);
const count = (rows, pred) => rows.reduce((n, r) => n + (pred(r) ? 1 : 0), 0);
const sum = (rows, pick) => rows.reduce((n, r) => n + pick(r), 0);
const prKey = (repo, number) => `${repo}#${number}`;
const isDraftSkip = (r) => r.outcome === "not-run" && /draft/i.test(r.reason);

/** End of the data: when the least recently collected repo was collected (the build time for older datasets). */
const dataEnd = (dataset) => dataset.collectedAt ?? dataset.generatedAt;

/** Start of the range: `days` before the end of the data, or the collection window start when `days` is 0. */
export function rangeStart(dataset, days) {
  return days > 0 ? new Date(new Date(dataEnd(dataset)).getTime() - days * DAY).toISOString() : dataset.windowStart;
}

/**
 * Human-time credit for fixed findings: an agent finding saves the full `minutesPerFixedFinding`; a copilot finding
 * saves `copilotShare` of it; a human finding saves nothing. A finding a person raised independently (before or after
 * the agent) saved nobody's time, so neither side is credited for it.
 */
export function timeModel(threads, tm) {
  const fixed = threads.filter((t) => t.outcome === "fixed");
  const agent = count(fixed, (t) => t.kind === "agent" && !t.duplicatedByHumanLater && !t.duplicatesEarlierHuman);
  const copilot = count(fixed, (t) => t.kind === "copilot" && !t.dupeOf?.humanAfterAuto);
  const savedAgent = agent * tm.minutesPerFixedFinding;
  const savedCopilot = copilot * tm.minutesPerFixedFinding * tm.copilotShare;
  return { fixedAgentFindings: agent, fixedCopilotFindings: copilot, savedAgent, savedCopilot, saved: savedAgent + savedCopilot };
}

function runSummary(rows) {
  const counted = rows.filter((r) => COUNTED.has(r.outcome));
  return {
    total: counted.length,
    success: count(counted, (r) => r.outcome === "success"),
    exitEarly: count(counted, (r) => r.outcome === "exit-early"),
    failed: count(counted, (r) => r.outcome === "failed"),
    cancelled: count(rows, (r) => r.outcome === "cancelled"),
    notRun: count(rows, (r) => r.outcome === "not-run"),
  };
}
function reasonTable(rows) {
  const counted = rows.filter((r) => COUNTED.has(r.outcome));
  const m = new Map();
  for (const r of counted.filter((r) => r.outcome !== "success")) {
    const k = `${r.outcome}\u0000${r.reason}`;
    m.set(k, (m.get(k) ?? 0) + 1);
  }
  return [...m.entries()].sort((a, b) => b[1] - a[1])
    .map(([k, n]) => { const [outcome, reason] = k.split("\u0000"); return { outcome, reason, runs: n, share: ratio(n, counted.length) }; });
}
const decidedOf = (threads) => threads.filter((t) => DECIDED.has(t.outcome));
const fixedRate = (threads) => { const d = decidedOf(threads); return ratio(count(d, (t) => t.outcome === "fixed"), d.length); };

function groupBy(rows, key) {
  const m = new Map();
  for (const r of rows) {
    const k = key(r);
    if (!m.has(k)) m.set(k, []);
    m.get(k).push(r);
  }
  return m;
}
const outcomeCounts = (rows) => Object.fromEntries(OUTCOMES.map((o) => [o, count(rows, (t) => t.outcome === o)]));

/** PRs merged in the range (and their threads and findings), weeks and helpers shared by both dashboards. */
function scope(dataset, f) {
  const now = dataEnd(dataset);
  const from = rangeStart(dataset, f.days);
  const inRange = (ts) => !!ts && ts >= from && ts <= now;
  const libAuthor = (lib, authorKind) => (!f.lib || lib === f.lib) && (!f.author || authorKind === f.author);
  // Merged PRs only: open PRs are still collecting comments, and closed ones are mostly abandoned AutoPRs.
  const eligible = dataset.prs.filter((p) => p.state === "merged" && p.createdAt >= dataset.windowStart && libAuthor(p.lib, p.authorKind));
  const prs = eligible.filter((p) => inRange(p.mergedAt));
  const prKeys = new Set(prs.map((p) => prKey(p.repo, p.number)));
  const weekList = [];
  for (let w = weekOf(from); w <= weekOf(now); w = weekOf(new Date(new Date(w).getTime() + 7 * DAY))) weekList.push(w);
  return {
    now, from, inRange, libAuthor, prs, weekList,
    weeks: (new Date(now) - new Date(from)) / DAY / 7,
    eligibleKeys: new Set(eligible.map((p) => prKey(p.repo, p.number))),
    threads: dataset.threads.filter((t) => prKeys.has(prKey(t.repo, t.pr))),
    findings: (dataset.findings ?? []).filter((x) => prKeys.has(prKey(x.repo, x.pr))),
    // Weeks the range cuts (its first week, the current week) hold less than a week of data.
    partial: (w) => w < from.slice(0, 10) || new Date(new Date(w).getTime() + 7 * DAY).toISOString() > now,
    byWeek: (rows, pick) => {
      const m = new Map(weekList.map((w) => [w, []]));
      for (const x of rows) m.get(weekOf(pick(x)))?.push(x);
      return m;
    },
  };
}

/**
 * Findings that review agents posted as PR conversation comments. Only fix requests (blocking or warning, not asking
 * a person to confirm something) get a fixed rate: files that informational and confirm items name often change for
 * unrelated reasons.
 */
function conversationSummary(findings, prs, repo) {
  if (!repo.conversationReviewers?.length) return null;
  const fix = findings.filter((x) => x.severity !== "informational" && x.kind === "fix");
  const n = (o) => count(fix, (x) => x.outcome === o);
  const reviewed = count(prs, (p) => p.reviewComments > 0);
  return {
    reviewers: repo.conversationReviewers,
    prsReviewed: reviewed,
    reviewedShare: ratio(reviewed, prs.length),
    findings: findings.length,
    fixRequests: fix.length,
    confirmRequests: count(findings, (x) => x.severity !== "informational" && x.kind === "confirm"),
    informational: count(findings, (x) => x.severity === "informational"),
    fixed: n("fixed"), notFixed: n("not-fixed"), unknown: n("unknown"),
    fixedRate: ratio(n("fixed"), n("fixed") + n("not-fixed")),
    fixRequestsPerPr: ratio(fix.length, prs.length),
  };
}

function conversationTables(findings) {
  const type = (x) => (x.severity === "informational" ? "informational note" : x.kind === "confirm" ? `asks to confirm (${x.severity})` : `fix request (${x.severity})`);
  const order = ["fix request (blocking)", "fix request (warning)", "asks to confirm (blocking)", "asks to confirm (warning)", "informational note"];
  const fix = findings.filter((x) => x.severity !== "informational" && x.kind === "fix");
  return {
    byType: [...groupBy(findings, type).entries()].sort(([a], [b]) => order.indexOf(a) - order.indexOf(b)).map(([t, rows]) => ({
      type: t, findings: rows.length, tracked: t.startsWith("fix request"),
      fixed: count(rows, (x) => x.outcome === "fixed"), notFixed: count(rows, (x) => x.outcome === "not-fixed"), unknown: count(rows, (x) => x.outcome === "unknown"),
    })),
    fixWhy: [...groupBy(fix, (x) => `${x.outcome}\u0000${x.why}`).entries()].sort((a, b) => b[1].length - a[1].length)
      .map(([k, rows]) => { const [outcome, why] = k.split("\u0000"); return { outcome, why, findings: rows.length }; }),
    rules: [...groupBy(findings, (x) => `${x.rule}\u0000${type(x)}`).entries()].sort((a, b) => b[1].length - a[1].length).map(([k, rows]) => {
      const [rule, t] = k.split("\u0000");
      return { rule, type: t, findings: rows.length, fixed: count(rows, (x) => x.outcome === "fixed"), notFixed: count(rows, (x) => x.outcome === "not-fixed") };
    }),
  };
}

/**
 * The two headline numbers: who wrote the review comments, and how often agent ones got fixed, with the human rate for
 * reference. Comments are inline review threads on merged PRs plus fix requests that review agents post as PR
 * conversation comments. Here "agent" also covers copilot comments (a person posting an AI-written review).
 */
function headline(threads, findings) {
  const fix = findings.filter((x) => x.severity !== "informational" && x.kind === "fix");
  const agent = threads.filter((t) => t.kind === "agent" || t.kind === "copilot");
  const human = threads.filter((t) => t.kind === "human");
  const comments = { agent: agent.length + fix.length, human: human.length };
  const total = comments.agent + comments.human;
  const fixed = (rows) => count(rows, (x) => x.outcome === "fixed");
  const agentDecided = decidedOf(agent).length + count(fix, (x) => x.outcome === "fixed" || x.outcome === "not-fixed");
  return {
    comments,
    total,
    agentShare: ratio(comments.agent, total),
    agentFixedRate: ratio(fixed(agent) + fixed(fix), agentDecided),
    agentDecided,
    humanFixedRate: fixedRate(human),
    humanDecided: decidedOf(human).length,
  };
}

/** Headline numbers for one repo over a range `weeks` long. */
function repoKpis(repo, prs, threads, findings, firstPass, tm, weeks) {
  const of = (kind) => threads.filter((t) => t.kind === kind);
  const agentDecided = decidedOf(of("agent"));
  const personThreads = threads.filter((t) => t.kind !== "agent");
  const comments = Object.fromEntries(KINDS.map((k) => [k, sum(prs, (p) => p.comments[k])]));
  const time = timeModel(threads, tm);
  const fp = runSummary(firstPass);
  return {
    prs: prs.length,
    headline: headline(threads, findings),
    comments,
    perPr: Object.fromEntries(KINDS.map((k) => [k, ratio(comments[k], prs.length)])),
    copilotShare: ratio(comments.copilot, comments.human + comments.copilot),
    fixedRate: Object.fromEntries(KINDS.map((k) => [k, fixedRate(of(k))])),
    decided: Object.fromEntries(KINDS.map((k) => [k, decidedOf(of(k)).length])),
    agentDismissedRate: ratio(count(agentDecided, (t) => t.outcome === "dismissed"), agentDecided.length),
    personComments: personThreads.length,
    repeatedAgentRate: ratio(count(personThreads, (t) => t.dupeOf?.humanAfterAuto), personThreads.length),
    time,
    savedMinutesPerPr: ratio(time.saved, prs.length),
    savedHoursPerWeek: prs.length && weeks > 0 ? time.saved / weeks / 60 : null,
    firstPassRuns: fp,
    firstPassSuccessRate: ratio(fp.success, fp.total),
    firstPassCouldNotReview: sum(prs, (p) => p.firstPassCouldNotReview),
    conversation: conversationSummary(findings, prs, repo),
  };
}

/**
 * Cross-language dashboard over PRs merged in the last `days` days (0 = since the collection window start): a
 * comparison of every repo and weekly trend lines, plus series and tables for `repo`. Weekly buckets go by PR merge
 * week for comments and by start date for runs. `filters`: { repo, lib, author, days }; `tm`: { minutesPerFixedFinding, copilotShare }.
 */
export function computeMetrics(dataset, filters = DEFAULT_FILTERS, tm = dataset.timeModel) {
  const f = { ...DEFAULT_FILTERS, ...filters };
  const s = scope(dataset, f);
  const firstPassFor = (key) => (dataset.runs[key]?.firstPass ?? []).filter((x) => s.inRange(x.at));
  const prsByRepo = groupBy(s.prs, (p) => p.repo);
  const threadsByRepo = groupBy(s.threads, (t) => t.repo);
  const findingsByRepo = groupBy(s.findings, (x) => x.repo);
  const comparison = dataset.repos.map((r) => ({
    key: r.key, label: r.label,
    ...repoKpis(r, prsByRepo.get(r.key) ?? [], threadsByRepo.get(r.key) ?? [], findingsByRepo.get(r.key) ?? [], firstPassFor(r.key), tm, s.weeks),
  }));
  const weeklyByRepo = (sc) => {
    const prsBy = groupBy(sc.prs, (p) => p.repo), threadsBy = groupBy(sc.threads, (t) => t.repo), findingsBy = groupBy(sc.findings, (x) => x.repo);
    return Object.fromEntries(dataset.repos.map(({ key }) => [key, {
      prs: sc.byWeek(prsBy.get(key) ?? [], (p) => p.mergedAt),
      threads: sc.byWeek(threadsBy.get(key) ?? [], (t) => t.prMergedAt),
      findings: sc.byWeek(findingsBy.get(key) ?? [], (x) => x.prMergedAt),
    }]));
  };
  const repoWeeks = weeklyByRepo(s);
  // The comparison trend lines always span every collected week; the range only scopes the rest.
  const full = f.days > 0 ? scope(dataset, { ...f, days: 0 }) : s;
  const fullWeeks = full === s ? repoWeeks : weeklyByRepo(full);
  const trend = full.weekList.map((week) => {
    const row = { week, partial: full.partial(week), agentShare: {}, agentFixedRate: {}, savedHours: {} };
    for (const { key } of dataset.repos) {
      const ps = fullWeeks[key].prs.get(week), th = fullWeeks[key].threads.get(week);
      const h = headline(th, fullWeeks[key].findings.get(week));
      row.agentShare[key] = h.agentShare;
      row.agentFixedRate[key] = h.agentFixedRate;
      row.savedHours[key] = ps.length ? timeModel(th, tm).saved / 60 : null;
    }
    return row;
  });

  const repo = dataset.repos.find((r) => r.key === f.repo) ?? dataset.repos[0];
  const rThreads = threadsByRepo.get(repo.key) ?? [];
  const firstPassByWeek = s.byWeek(firstPassFor(repo.key), (r) => r.at);
  const series = s.weekList.map((w) => {
    const ps = repoWeeks[repo.key].prs.get(w), th = repoWeeks[repo.key].threads.get(w), fp = firstPassByWeek.get(w);
    const time = timeModel(th, tm);
    const personThreads = th.filter((t) => t.kind !== "agent");
    return {
      week: w,
      partial: s.partial(w),
      time: { savedAgent: time.savedAgent / 60, savedCopilot: time.savedCopilot / 60 },
      firstPassRuns: { success: count(fp, (r) => r.outcome === "success"), exitEarly: count(fp, (r) => r.outcome === "exit-early"),
        failed: count(fp, (r) => r.outcome === "failed"), cancelled: count(fp, (r) => r.outcome === "cancelled") },
      outcomes: Object.fromEntries(KINDS.map((k) => [k, outcomeCounts(th.filter((t) => t.kind === k))])),
      perPr: { prs: ps.length, ...Object.fromEntries(KINDS.map((k) => [k, ratio(sum(ps, (p) => p.comments[k]), ps.length) ?? 0])) },
      repeats: { repeatedAgent: count(personThreads, (t) => t.dupeOf?.humanAfterAuto), other: count(personThreads, (t) => !t.dupeOf?.humanAfterAuto) },
    };
  });

  // Inline review comments posted each day in the range, on PRs that have merged since.
  const daily = [];
  const dayIndex = new Map();
  for (let d = new Date(s.from.slice(0, 10)); d <= new Date(s.now); d = new Date(d.getTime() + DAY)) {
    const row = { day: d.toISOString().slice(0, 10), agent: 0, human: 0, copilot: 0 };
    dayIndex.set(row.day, row);
    daily.push(row);
  }
  for (const t of dataset.threads)
    if (t.repo === repo.key && s.inRange(t.at) && s.eligibleKeys.has(prKey(t.repo, t.pr))) {
      const row = dayIndex.get(t.at.slice(0, 10));
      if (row) row[t.kind]++;
    }

  // Agents first (largest first), then the human and copilot baselines.
  const isAgent = (k) => k.startsWith("agent");
  const reviewers = [...groupBy(rThreads, (t) => (t.kind === "agent" ? `agent: ${t.agent}` : t.kind)).entries()]
    .sort(([a, ra], [b, rb]) => (isAgent(a) === isAgent(b) ? rb.length - ra.length : isAgent(a) ? -1 : 1))
    .map(([reviewer, rows]) => {
      const o = outcomeCounts(rows);
      const decided = decidedOf(rows).length;
      return { reviewer, comments: rows.length, ...o, fixedRate: ratio(o.fixed, decided), dismissedRate: ratio(o.dismissed, decided) };
    });
  const severity = ["red", "yellow", "info", "unmarked"].map((sv) => {
    const rows = rThreads.filter((t) => t.kind === "agent" && t.severity === sv);
    return { severity: sv, comments: rows.length, fixed: count(rows, (t) => t.outcome === "fixed"), dismissed: count(rows, (t) => t.outcome === "dismissed"),
      fixedRate: fixedRate(rows) };
  }).filter((r) => r.comments);

  return {
    meta: { generatedAt: dataset.generatedAt, dataEnd: s.now, windowStart: dataset.windowStart, from: s.from, days: f.days, weeks: s.weeks, filters: f, timeModel: tm, repos: dataset.repos },
    comparison,
    trend,
    details: {
      repo,
      kpis: comparison.find((c) => c.key === repo.key),
      openPrs: count(dataset.prs, (p) => p.repo === repo.key && p.state === "open" && p.createdAt >= dataset.windowStart && s.libAuthor(p.lib, p.authorKind)),
      series,
      daily,
      tables: { reviewers, severity, firstPassReasons: reasonTable(firstPassFor(repo.key)) },
      conversation: repo.conversationReviewers?.length ? conversationTables(findingsByRepo.get(repo.key) ?? []) : null,
    },
  };
}

/**
 * pr-re-review dashboard for the repo that runs it: run outcomes and failure reasons (runs started in the range, on
 * PRs matching the library/author filters when the PR is known), and what happened to re-review findings and fixes
 * it verified on PRs merged in the range.
 */
export function computeReReview(dataset, filters = DEFAULT_FILTERS, tm = dataset.timeModel) {
  const f = { ...DEFAULT_FILTERS, ...filters };
  const s = scope(dataset, f);
  const repo = dataset.repos.find((r) => r.reReview) ?? dataset.repos[0];
  const prByNumber = new Map(dataset.prs.filter((p) => p.repo === repo.key).map((p) => [p.number, p]));
  const filtered = !!(f.lib || f.author);
  const runFilter = (r) => { if (!filtered) return true; const p = prByNumber.get(r.pr); return !!p && s.libAuthor(p.lib, p.authorKind); };
  const all = (dataset.runs[repo.key]?.reReview ?? []).filter((r) => s.inRange(r.at) && r.outcome !== "replay" && runFilter(r));
  const runs = all.filter((r) => !isDraftSkip(r));
  const prs = s.prs.filter((p) => p.repo === repo.key);
  const threads = s.threads.filter((t) => t.repo === repo.key);
  const findings = threads.filter((t) => t.kind === "agent" && t.agent === "re-review");
  const verified = threads.filter((t) => t.verifiedByBot);
  const reviewed = prs.filter((p) => p.reReviews > 0);
  const runTotals = runSummary(runs);
  const time = timeModel(findings, tm);
  const o = outcomeCounts(findings);

  const runsByWeek = s.byWeek(runs, (r) => r.at);
  const prsByWeek = s.byWeek(prs, (p) => p.mergedAt);
  const findingsByWeek = s.byWeek(findings, (t) => t.prMergedAt);
  const verifiedByWeek = s.byWeek(verified, (t) => t.prMergedAt);
  const series = s.weekList.map((w) => {
    const rr = runsByWeek.get(w), ps = prsByWeek.get(w);
    return {
      week: w,
      partial: s.partial(w),
      runs: { success: count(rr, (r) => r.outcome === "success"), exitEarly: count(rr, (r) => r.outcome === "exit-early"),
        failed: count(rr, (r) => r.outcome === "failed"), other: count(rr, (r) => ["cancelled", "not-run"].includes(r.outcome)) },
      findings: outcomeCounts(findingsByWeek.get(w)),
      verified: verifiedByWeek.get(w).length,
      reReviewedShare: ratio(count(ps, (p) => p.reReviews > 0), ps.length),
    };
  });
  const verifiedOf = groupBy(verified, (t) => (t.kind === "agent" ? `agent: ${t.agent}` : t.kind));

  // Runs per day; the range starts and ends mid-day, so its first and last days are partial.
  const daily = [];
  const dayIndex = new Map();
  for (let d = new Date(s.from.slice(0, 10)); d <= new Date(s.now); d = new Date(d.getTime() + DAY)) {
    const row = { day: d.toISOString().slice(0, 10), partial: false, success: 0, exitEarly: 0, failed: 0, other: 0 };
    dayIndex.set(row.day, row);
    daily.push(row);
  }
  if (daily.length) {
    daily[0].partial = s.from.slice(11, 19) !== "00:00:00";
    daily[daily.length - 1].partial = true;
  }
  const dayKey = { success: "success", "exit-early": "exitEarly", failed: "failed" };
  for (const r of runs) {
    const row = dayIndex.get(r.at.slice(0, 10));
    if (row) row[dayKey[r.outcome] ?? "other"]++;
  }

  // AI credits by the day a run started, by its outcome. Replays and draft skips count here: whatever they spent is cost.
  const costRuns = (dataset.runs[repo.key]?.reReview ?? []).filter((r) => s.inRange(r.at) && runFilter(r));
  const known = costRuns.filter((r) => r.aic != null);
  const costKey = (r) => (r.aicAssumed ? "assumed" : r.outcome === "success" ? "published" : r.outcome === "failed" ? "failed" : r.outcome === "exit-early" ? "exitEarly" : "other");
  for (const row of daily) row.aic = { published: 0, failed: 0, exitEarly: 0, other: 0, assumed: 0 };
  for (const r of known) {
    const row = dayIndex.get(r.at.slice(0, 10));
    if (row) row.aic[costKey(r)] += r.aic;
  }
  const limits = dataset.runs[repo.key]?.aicLimits ?? [];
  for (const row of daily) row.aicLimit = limits.filter((x) => x.at.slice(0, 10) <= row.day).at(-1)?.limit ?? null;
  const totalAic = sum(known, (r) => r.aic);
  // Average over the days the accounting covers, which can start after the range does.
  const firstKnown = known.map((r) => r.at).sort()[0];
  const costDays = firstKnown ? (new Date(s.now) - new Date(firstKnown > s.from ? firstKnown : s.from)) / DAY : 0;

  return {
    meta: { generatedAt: dataset.generatedAt, dataEnd: s.now, windowStart: dataset.windowStart, from: s.from, days: f.days, weeks: s.weeks, filters: f, timeModel: tm, repo },
    kpis: {
      runs: runTotals,
      successRate: ratio(runTotals.success, runTotals.total), exitEarlyRate: ratio(runTotals.exitEarly, runTotals.total), failedRate: ratio(runTotals.failed, runTotals.total),
      draftSkips: count(all, isDraftSkip),
      prs: prs.length, prsReReviewed: reviewed.length, reReviewedShare: ratio(reviewed.length, prs.length),
      reviewsPerReReviewedPr: ratio(sum(reviewed, (p) => p.reReviews), reviewed.length),
      findings: findings.length, ...o, findingsFixedRate: fixedRate(findings),
      verifiedFixes: verified.length,
      savedHours: time.savedAgent / 60,
      savedHoursPerWeek: s.weeks > 0 ? time.savedAgent / s.weeks / 60 : null,
      aic: {
        total: totalAic,
        perDay: costDays > 0 ? totalAic / costDays : null,
        perPublishedReview: ratio(totalAic, count(costRuns, (r) => r.outcome === "success")),
        notPublishedShare: ratio(sum(known.filter((r) => r.outcome !== "success"), (r) => r.aic), totalAic),
        assumed: sum(known.filter((r) => r.aicAssumed), (r) => r.aic),
        coverage: ratio(known.length, costRuns.length),
        limit: limits.at(-1)?.limit ?? null,
      },
    },
    series,
    daily,
    tables: {
      reasons: reasonTable(runs),
      verifiedByReviewer: [...verifiedOf.entries()].sort((a, b) => b[1].length - a[1].length).map(([reviewer, rows]) => ({ reviewer, fixes: rows.length })),
    },
  };
}

/** Agent review threads on PRs merged in the range, for the audit view, newest first. */
export function listThreads(dataset, { repo = "net", outcome = "", agent = "", days = 30, limit = 50 } = {}) {
  const from = rangeStart(dataset, days);
  return dataset.threads
    .filter((t) => t.repo === repo && t.kind === "agent" && t.prState === "merged" && t.prMergedAt >= from &&
      (!outcome || t.outcome === outcome) && (!agent || t.agent === agent))
    .sort((a, b) => b.at.localeCompare(a.at))
    .slice(0, limit)
    .map(({ url, pr, at, agent: name, outcome: o, why, severity, bodyStart, dupeOf, thumbsUp, thumbsDown }) =>
      ({ url, pr, at, agent: name, outcome: o, why, severity, bodyStart, dupeOf, thumbsUp, thumbsDown }));
}

/**
 * Conversation-comment findings on PRs merged in the range, newest first. `type`: "fix" (fix requests), "confirm"
 * (asks a person to confirm), "informational", or "" for all.
 */
export function listFindings(dataset, { repo = "java", type = "fix", outcome = "", days = 30, limit = 50 } = {}) {
  const from = rangeStart(dataset, days);
  const typeOf = (x) => (x.severity === "informational" ? "informational" : x.kind);
  return (dataset.findings ?? [])
    .filter((x) => x.repo === repo && x.prState === "merged" && x.prMergedAt >= from && (!type || typeOf(x) === type) && (!outcome || x.outcome === outcome))
    .sort((a, b) => b.at.localeCompare(a.at))
    .slice(0, limit)
    .map(({ url, pr, at, severity, rule, kind, path, outcome: o, why, text, reports }) => ({ url, pr, at, severity, rule, kind, path, outcome: o, why, text, reports }));
}

/** A repo's classified runs started in the range, for drill-down, newest first. */
export function listRuns(dataset, { repo = "net", workflow = "reReview", outcome = "", days = 30, limit = 50 } = {}) {
  const from = rangeStart(dataset, days);
  return (dataset.runs[repo]?.[workflow] ?? [])
    .filter((r) => r.at >= from && r.outcome !== "replay" && !isDraftSkip(r) && (!outcome || r.outcome === outcome))
    .sort((a, b) => b.at.localeCompare(a.at))
    .slice(0, limit);
}
