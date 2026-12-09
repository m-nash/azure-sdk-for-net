// Reads the AI-credit (AIC) accounting that a gh-aw workflow's daily guardrail logs in its activation job: the AIC it
// computed for every run of the workflow in the previous 24 hours, the runs whose accounting failed (counted at the
// per-run cap), and the daily limit. Guardrail accounting is the workflow's own estimate, not provider billing.

const LINE = /\[daily-workflow-aic\] (Computed run AIC|Assuming max AI Credits[^:{]*|Resolved daily AIC guardrail limits): (\{.*\})\s*$/;
const SUMMARY = /Daily workflow AIC guardrail (?:not )?exceeded[^(]*?\(?([\d.]+)\/(\d+)/;

/** Returns { runs: { <runId>: { aic, reason, assumed } }, limit, windowTotal } from one activation job log. */
export function parseAicLog(text) {
  const runs = {};
  const assumed = {};
  let limit = null;
  for (const line of (text ?? "").split("\n")) {
    const m = LINE.exec(line);
    if (!m) continue;
    let o;
    try { o = JSON.parse(m[2]); } catch { continue; }
    if (m[1] === "Computed run AIC") runs[o.runId] = { aic: o.aic, reason: o.reason, assumed: false };
    else if (m[1].startsWith("Assuming")) assumed[o.runId] = o.assumedAIC;
    else limit = o.dailyAICThreshold ?? limit;
  }
  for (const [id, aic] of Object.entries(assumed)) runs[id] = { aic, reason: "accounting failed; per-run cap assumed", assumed: true };
  const s = SUMMARY.exec(text ?? "");
  return { runs, limit: limit ?? (s ? Number(s[2]) : null), windowTotal: s ? Number(s[1]) : null };
}

/**
 * AI credits a run recorded in its `usage` artifact: for each component (agent, detection), the last running total of
 * `ai_credits_total` in its token_usage.jsonl, summed. `components` maps component name → token_usage.jsonl text.
 * This is the same accounting the guardrail logs as "covered_components".
 */
export function aicFromUsage(components) {
  let total = 0;
  for (const text of Object.values(components)) {
    let max = 0;
    for (const line of text.split("\n")) {
      if (!line.trim()) continue;
      try { max = Math.max(max, JSON.parse(line).ai_credits_total ?? 0); } catch { /* partial line */ }
    }
    total += max;
  }
  return total;
}

/**
 * Merges one scan's per-run AIC into `known` (runId → { aic, reason, assumed, scannedAt }). A measured value beats an
 * assumed one; otherwise the later scan wins, since it saw the run finish.
 */
export function mergeAic(known, scan, scannedAt) {
  for (const [id, o] of Object.entries(scan.runs)) {
    const prev = known[id];
    if (!prev || (prev.assumed && !o.assumed) || (prev.assumed === o.assumed && prev.scannedAt <= scannedAt)) known[id] = { ...o, scannedAt };
  }
  return known;
}
