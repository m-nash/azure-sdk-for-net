import { test } from "node:test";
import assert from "node:assert/strict";
import { parseAicLog, mergeAic, aicFromUsage } from "../src/analysis/aic.mjs";

const log = [
  `2026-12-04T23:28:33.4972358Z [daily-workflow-aic] Resolved daily AIC guardrail limits: {"dailyAICThreshold":10000,"perRunMaxAICredits":1000,"perRunFallbackAvailable":true}`,
  `2026-12-04T23:28:38.1878984Z [daily-workflow-aic] Computed run AIC: {"runId":11,"aic":0,"reason":"all_billable_jobs_skipped"}`,
  `2026-12-04T23:28:39.4347765Z [daily-workflow-aic] Computed run AIC from artifact: {"runId":12,"artifactId":1,"aic":115.6,"reason":"covered_components"}`,
  `2026-12-04T23:28:39.4349263Z [daily-workflow-aic] Computed run AIC: {"runId":12,"aic":115.6,"reason":"artifact_accounting"}`,
  `2026-12-04T23:28:40.1Z ##[warning][daily-workflow-aic] Assuming max AI Credits after all accounting sources failed: {"runId":13,"runAttempt":1,"assumedAIC":1000,"error":"Incomplete metadata"}`,
  `2026-12-04T23:28:41.1Z Daily workflow AIC guardrail not exceeded (1115.6/10000).`,
].join("\n");

test("parseAicLog reads per-run AIC, assumed runs, the daily limit and the window total", () => {
  const p = parseAicLog(log);
  assert.deepEqual(p.runs, {
    11: { aic: 0, reason: "all_billable_jobs_skipped", assumed: false },
    12: { aic: 115.6, reason: "artifact_accounting", assumed: false },
    13: { aic: 1000, reason: "accounting failed; per-run cap assumed", assumed: true },
  });
  assert.deepEqual([p.limit, p.windowTotal], [10000, 1115.6]);
  // Older logs carry only the summary; the limit then comes from it.
  const old = parseAicLog("Daily workflow AIC guardrail exceeded for Pull Request Re-Review: 5218.18/5000 (measured AIC: 4218.18)");
  assert.deepEqual([Object.keys(old.runs).length, old.limit, old.windowTotal], [0, 5000, 5218.18]);
});

test("aicFromUsage sums each component's last running AI-credit total", () => {
  const usage = (...totals) => totals.map((t) => JSON.stringify({ event: "token_usage", ai_credits_total: t })).join("\n") + "\n";
  // Matches the guardrail's 115.608812 for run 47445012175 (agent 101.18179 + detection 14.427022).
  assert.equal(aicFromUsage({ agent: usage(25.86545, 101.18179), detection: usage(14.427022) }), 115.608812);
  assert.equal(aicFromUsage({}), 0);
});

test("mergeAic prefers measured values, then the latest scan", () => {
  const known = mergeAic({}, { runs: { 1: { aic: 1000, assumed: true }, 2: { aic: 10, assumed: false } } }, "2026-12-01T00:00:00Z");
  mergeAic(known, { runs: { 1: { aic: 80, assumed: false }, 2: { aic: 1000, assumed: true } } }, "2026-12-01T12:00:00Z");
  mergeAic(known, { runs: { 2: { aic: 12, assumed: false } } }, "2026-12-02T00:00:00Z");
  assert.deepEqual([known[1].aic, known[2].aic], [80, 12]);
});
