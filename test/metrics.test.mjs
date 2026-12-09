import { test } from "node:test";
import assert from "node:assert/strict";
import { computeMetrics, computeReReview, timeModel } from "../src/analysis/metrics.mjs";

const tm = { minutesPerFixedFinding: 10, copilotShare: 0.5 };
const thread = (o) => ({ repo: "net", pr: 1, kind: "agent", agent: "first-pass", rootIsPrAuthor: false, lib: "dataplane", prAuthorKind: "human",
  prState: "merged", prMergedAt: "2026-11-10T00:00:00Z", at: "2026-11-03T00:00:00Z", severity: "yellow", ...o });
const pr = (o) => ({ repo: "net", number: 1, createdAt: "2026-11-03T00:00:00Z", mergedAt: "2026-11-10T00:00:00Z", lib: "dataplane",
  authorKind: "human", state: "merged", comments: { agent: 0, human: 0, copilot: 0 }, firstPassCouldNotReview: 0, ...o });
const noRuns = { reReview: [], firstPass: [], provisioning: [] };

test("timeModel credits fixed agent findings fully, copilot findings by half, and human findings not at all", () => {
  const r = timeModel([
    thread({ outcome: "fixed" }),
    thread({ outcome: "fixed", duplicatedByHumanLater: true }), // a person raised it anyway: no time saved
    thread({ outcome: "dismissed" }), // no cost is subtracted
    thread({ kind: "copilot", outcome: "fixed" }),
    thread({ kind: "copilot", outcome: "fixed", dupeOf: { humanAfterAuto: true } }), // the agent already found it
    thread({ kind: "human", outcome: "fixed" }),
  ], tm);
  assert.deepEqual([r.fixedAgentFindings, r.fixedCopilotFindings, r.savedAgent, r.savedCopilot, r.saved], [1, 1, 10, 5, 15]);
});

test("computeMetrics compares repos over PRs merged in the range and details the selected repo", () => {
  const dataset = {
    generatedAt: "2026-11-20T00:00:00Z", windowStart: "2026-08-30T00:00:00Z", timeModel: tm,
    repos: [{ key: "net", label: ".NET", repo: "o/net" }, { key: "js", label: "JS", repo: "o/js" }],
    prs: [
      pr({ number: 1, comments: { agent: 3, human: 3, copilot: 1 } }),
      pr({ number: 2, state: "open", mergedAt: null, comments: { agent: 0, human: 10, copilot: 0 } }),
      pr({ number: 3, createdAt: "2026-09-20T00:00:00Z", mergedAt: "2026-10-01T00:00:00Z", comments: { agent: 9, human: 0, copilot: 0 } }),
      pr({ repo: "js", number: 1, comments: { agent: 2, human: 0, copilot: 0 } }),
    ],
    threads: [
      thread({ outcome: "fixed" }), thread({ outcome: "fixed" }), thread({ outcome: "dismissed" }),
      thread({ pr: 2, prState: "open", prMergedAt: null, outcome: "open" }),
      thread({ pr: 3, prMergedAt: "2026-10-01T00:00:00Z", at: "2026-09-28T00:00:00Z", outcome: "fixed" }),
      thread({ kind: "human", outcome: "fixed" }), thread({ kind: "human", outcome: "dismissed" }),
      thread({ kind: "copilot", outcome: "fixed" }),
      thread({ repo: "js", outcome: "fixed" }), thread({ repo: "js", outcome: "dismissed" }),
    ],
    runs: { net: noRuns, js: { ...noRuns, firstPass: [{ at: "2026-11-05T00:00:00Z", outcome: "success" }, { at: "2026-11-06T00:00:00Z", outcome: "failed", reason: "x" }] } },
  };
  // 28 days back from 2026-11-20: PR 3 merged before the range and PR 2 is still open, so neither counts.
  const m = computeMetrics(dataset, { repo: "js", days: 28 });
  const [net, js] = m.comparison;
  assert.deepEqual([net.prs, js.prs], [1, 1]);
  assert.deepEqual(net.perPr, { agent: 3, human: 3, copilot: 1 });
  assert.equal(net.copilotShare, 1 / 4);
  assert.deepEqual(net.fixedRate, { agent: 2 / 3, human: 1 / 2, copilot: 1 });
  // Two fixed agent findings at 10 minutes plus one copilot finding at 5, over a four-week range.
  assert.equal(net.savedMinutesPerPr, 25);
  assert.equal(net.savedHoursPerWeek, 25 / 4 / 60);
  // Headline: 3 agent + 1 copilot (both "agent" here) of 6 comments; 3 of their 4 decided were fixed; humans fixed 1 of 2.
  assert.deepEqual(net.headline, { comments: { agent: 4, human: 2 }, total: 6, agentShare: 4 / 6,
    agentFixedRate: 3 / 4, agentDecided: 4, humanFixedRate: 1 / 2, humanDecided: 2 });
  assert.deepEqual([js.fixedRate.agent, js.firstPassSuccessRate, js.conversation], [1 / 2, 1 / 2, null]);
  assert.equal(m.details.repo.key, "js");
  assert.deepEqual(m.details.tables.firstPassReasons, [{ outcome: "failed", reason: "x", runs: 1, share: 1 / 2 }]);
  assert.deepEqual(m.details.series.map((r) => [r.week, r.partial]),
    [["2026-10-19", true], ["2026-10-26", false], ["2026-11-02", false], ["2026-11-09", false], ["2026-11-16", true]]);
  // The comparison trend spans every collected week, so PR 3 (merged before the range) still shows there.
  assert.deepEqual([m.trend[0].week, m.trend.at(-1).week, m.trend.length], ["2026-08-24", "2026-11-16", 13]);
  assert.equal(m.trend.find((r) => r.week === "2026-09-28").agentFixedRate.net, 1);

  const d = computeMetrics(dataset, { repo: "net", days: 28 }).details;
  assert.equal(d.openPrs, 1);
  assert.equal(d.series.find((r) => r.week === "2026-11-09").time.savedAgent, 20 / 60);
  assert.deepEqual(d.daily.find((r) => r.day === "2026-11-03"), { day: "2026-11-03", agent: 3, human: 2, copilot: 1 });
});

test("conversation findings: only fix requests get a fixed rate", () => {
  const finding = (o) => ({ repo: "java", pr: 1, prState: "merged", prMergedAt: "2026-11-10T00:00:00Z", severity: "blocking", kind: "fix",
    rule: "R", outcome: "fixed", why: "w", at: "2026-11-03T00:00:00Z", ...o });
  const dataset = {
    generatedAt: "2026-11-20T00:00:00Z", windowStart: "2026-08-30T00:00:00Z", timeModel: tm,
    repos: [{ key: "java", label: "Java", repo: "o/java", conversationReviewers: ["management-autopr-review"] }],
    prs: [pr({ repo: "java", number: 1, reviewComments: 2 }), pr({ repo: "java", number: 2, reviewComments: 0 })],
    threads: [],
    findings: [
      finding({}), finding({ severity: "warning", outcome: "not-fixed" }), finding({ outcome: "unknown" }),
      finding({ severity: "warning", kind: "confirm", outcome: "fixed" }), finding({ severity: "informational", outcome: "fixed" }),
      finding({ pr: 3 }), // not a PR merged in the range
    ],
    runs: {},
  };
  const m = computeMetrics(dataset, { repo: "java", days: 28 });
  const c = m.comparison[0].conversation;
  assert.deepEqual([c.prsReviewed, c.reviewedShare, c.fixRequests, c.confirmRequests, c.informational], [1, 1 / 2, 3, 1, 1]);
  assert.deepEqual([c.fixed, c.notFixed, c.unknown, c.fixedRate, c.fixRequestsPerPr], [1, 1, 1, 1 / 2, 3 / 2]);
  // Fix requests count as agent comments in the headline; unknown outcomes stay out of the fixed rate.
  const h = m.comparison[0].headline;
  assert.deepEqual([h.comments.agent, h.agentShare, h.agentFixedRate, h.agentDecided], [3, 1, 1 / 2, 2]);
  assert.deepEqual(m.details.conversation.byType.map((r) => [r.type, r.findings, r.tracked]),
    [["fix request (blocking)", 2, true], ["fix request (warning)", 1, true], ["asks to confirm (warning)", 1, false], ["informational note", 1, false]]);
});

test("computeReReview reports runs, re-review findings and verified fixes for the repo that runs it", () => {
  const run = (o) => ({ at: "2026-11-05T00:00:00Z", pr: 1, outcome: "success", reason: "review published", ...o });
  const dataset = {
    generatedAt: "2026-11-20T00:00:00Z", windowStart: "2026-08-30T00:00:00Z", timeModel: tm,
    repos: [{ key: "net", label: ".NET", repo: "o/net", reReview: true }, { key: "js", label: "JS", repo: "o/js" }],
    prs: [pr({ number: 1, reReviews: 2 }), pr({ number: 2, reReviews: 0, lib: "mgmt" })],
    threads: [
      thread({ agent: "re-review", outcome: "fixed" }), thread({ agent: "re-review", outcome: "dismissed" }),
      thread({ outcome: "fixed", verifiedByBot: true }),
    ],
    runs: { net: { reReview: [run({ aic: 100 }), run({ outcome: "failed", reason: "agent reported incomplete work", aic: 50 }),
      run({ outcome: "exit-early", reason: "read set over size cap", pr: 2, aic: 0 }), run({ outcome: "not-run", reason: "draft PR (workflow skipped)", aic: 0 }),
      run({ outcome: "replay", reason: "replay (workflow_dispatch)", aic: 1000, aicAssumed: true })],
    aicLimits: [{ at: "2026-11-01T00:00:00Z", limit: 5000 }, { at: "2026-11-10T00:00:00Z", limit: 10000 }] } },
  };
  const r = computeReReview(dataset, { days: 28 });
  assert.equal(r.meta.repo.key, "net");
  assert.deepEqual([r.kpis.runs.total, r.kpis.successRate, r.kpis.draftSkips], [3, 1 / 3, 1]);
  assert.deepEqual([r.kpis.prs, r.kpis.prsReReviewed, r.kpis.reviewsPerReReviewedPr], [2, 1, 2]);
  assert.deepEqual([r.kpis.findings, r.kpis.findingsFixedRate, r.kpis.verifiedFixes], [2, 1 / 2, 1]);
  assert.deepEqual(r.tables.reasons.map((x) => x.reason), ["agent reported incomplete work", "read set over size cap"]);
  // Daily runs leave out the draft skip and the replay.
  const day = r.daily.find((d) => d.day === "2026-11-05");
  assert.deepEqual([day.success, day.exitEarly, day.failed, day.other, day.partial], [1, 1, 1, 0, false]);
  // Cost counts every run, replays included; an assumed cost stays apart from measured ones.
  assert.deepEqual([day.aic, day.aicLimit], [{ published: 100, failed: 50, exitEarly: 0, other: 0, assumed: 1000 }, 5000]);
  assert.deepEqual(r.kpis.aic, { total: 1150, perDay: 1150 / 15, perPublishedReview: 1150, notPublishedShare: 1050 / 1150,
    assumed: 1000, coverage: 1, limit: 10000 });
  assert.deepEqual([r.daily[0].day, r.daily.at(-1).day, r.daily.at(-1).partial], ["2026-10-23", "2026-11-20", true]);
  // Ranges end when the data was collected, not when the dataset was built.
  const stale = computeReReview({ ...dataset, collectedAt: "2026-11-10T12:00:00Z" }, { days: 28 });
  assert.deepEqual([stale.meta.dataEnd, stale.daily.at(-1).day, stale.daily[0].day, stale.daily[0].partial], ["2026-11-10T12:00:00Z", "2026-11-10", "2026-10-13", true]);
  // Library filter: runs follow their PR's library.
  assert.equal(computeReReview(dataset, { days: 28, lib: "mgmt" }).kpis.runs.total, 1);
});