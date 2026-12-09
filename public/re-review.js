import { COLORS as C, fmt, esc, weeklyChart, table } from "./charts.js";
import { $, pct, n2, getJson, urlFilters } from "./common.js";

const filters = urlFilters({ days: "f-days", lib: "f-lib", author: "f-author", minutes: "t-minutes" });
let timer = null;
let repo = null;

const kpi = (label, value, detail = "") =>
  `<div class="kpi"><div class="d">${esc(label)}</div><div class="v">${esc(value)}</div><div class="d">${esc(detail)}</div></div>`;

function render(m) {
  const { meta, kpis: k, series, tables } = m;
  repo = meta.repo;
  $("sub").textContent = `${meta.repo.repo} · runs started and PRs merged ${meta.from.slice(0, 10)} → ${meta.dataEnd.slice(0, 10)} · data collected ${meta.dataEnd.replace("T", " ").slice(0, 16)}Z`;
  const all = $("f-days").querySelector?.('option[value="0"]');
  if (all) all.textContent = `all (since ${meta.windowStart.slice(0, 10)})`;
  if (document.activeElement !== $("t-minutes")) $("t-minutes").value = meta.timeModel.minutesPerFixedFinding;

  $("kpis").innerHTML = [
    kpi("Runs that published a review", pct(k.successRate), `${fmt(k.runs.success)} of ${fmt(k.runs.total)} runs`),
    kpi("Runs that exited early", pct(k.exitEarlyRate), `${fmt(k.runs.exitEarly)} runs`),
    kpi("Runs that failed", pct(k.failedRate), `${fmt(k.runs.failed)} runs`),
    kpi("Merged PRs re-reviewed", pct(k.reReviewedShare), `${fmt(k.prsReReviewed)} of ${fmt(k.prs)} merged PRs`),
    kpi("Re-reviews per re-reviewed PR", n2(k.reviewsPerReReviewedPr)),
    kpi("Re-review findings fixed", pct(k.findingsFixedRate), `${fmt(k.fixed)} of ${fmt(k.findings)} findings`),
    kpi("Fixes verified by re-review", fmt(k.verifiedFixes), "threads it confirmed fixed"),
    kpi("Est. human hours saved per week", fmt(k.savedHoursPerWeek, 1), `fixed re-review findings × ${fmt(meta.timeModel.minutesPerFixedFinding)} min`),
    kpi("AI Credits per day", fmt(k.aic.perDay), k.aic.limit ? `daily limit ${fmt(k.aic.limit)}` : ""),
    kpi("AI Credits per published review", fmt(k.aic.perPublishedReview), "credits of all runs ÷ reviews published"),
    kpi("AI Credits on runs that didn't publish", pct(k.aic.notPublishedShare), `of ${fmt(k.aic.total)} credits in the range`),
  ].join("");
  $("scope").textContent = `Run numbers cover runs started in the range; finding numbers cover PRs merged in the range. ${fmt(k.draftSkips)} pushes to draft PRs were skipped by design.`;

  weeklyChart($("chart-runs"), m.daily, {
    xKey: "day", width: 1240,
    bars: [
      { name: "published a review", color: C.ok, value: (r) => r.success },
      { name: "exited early", color: C.warn, value: (r) => r.exitEarly },
      { name: "failed", color: C.bad, value: (r) => r.failed },
      { name: "cancelled / awaiting fork approval", color: C.neutral, value: (r) => r.other },
    ],
  });
  table($("reasons"), [
    { label: "Outcome", value: (r) => r.outcome }, { label: "Reason", value: (r) => r.reason },
    { label: "Runs", num: true, value: (r) => fmt(r.runs) }, { label: "% of runs", num: true, value: (r) => pct(r.share) },
  ], tables.reasons.slice(0, 15));

  weeklyChart($("chart-aic"), m.daily, {
    xKey: "day", width: 1240,
    bars: [
      { name: "published a review", color: C.ok, value: (r) => r.aic.published },
      { name: "failed", color: C.bad, value: (r) => r.aic.failed },
      { name: "exited early", color: C.warn, value: (r) => r.aic.exitEarly },
      { name: "replays, cancelled, other", color: C.neutral, value: (r) => r.aic.other },
      { name: "accounting failed (per-run cap assumed)", color: C.pink, value: (r) => r.aic.assumed },
    ],
  });
  $("aic-note").textContent = `AI Credits each run spent, by the day it started and how it ended, as the workflow's own daily guardrail `
    + `accounts them from each run's usage artifact (an estimate, not provider billing). ${pct(k.aic.coverage)} of runs in the range have `
    + `an accounting; runs whose accounting failed count at the per-run cap the guardrail assumes (${fmt(k.aic.assumed)} credits here).`
    + (k.aic.limit ? ` The guardrail's daily limit is ${fmt(k.aic.limit)} credits.` : "");

  const outcomes = [
    { name: "fixed", color: C.ok, key: "fixed" }, { name: "deferred to a follow-up", color: C.warn, key: "deferred" },
    { name: "dismissed without a fix", color: C.bad, key: "dismissed" },
  ];
  if (series.some((r) => outcomes.some((o) => r.findings[o.key] > 0)))
    weeklyChart($("chart-findings"), series, {
      percent: true,
      bars: outcomes.map((o) => ({ name: o.name, color: o.color, value: (r) => r.findings[o.key] })),
      topLabel: (r, total) => `${fmt((100 * r.findings.fixed) / total)}%`,
    });
  else $("chart-findings").innerHTML = `<div class="note">No re-review findings on PRs merged in this range.</div>`;

  weeklyChart($("chart-verified"), series, { bars: [{ name: "fixes verified", color: C.ok, value: (r) => r.verified }] });
  table($("verified-by"), [
    { label: "Whose comment was verified fixed", value: (r) => r.reviewer }, { label: "Fixes", num: true, value: (r) => fmt(r.fixes) },
  ], tables.verifiedByReviewer);

  weeklyChart($("chart-coverage"), series, {
    width: 1240, unit: "%", max: 100,
    lines: [{ name: "merged PRs with at least one published re-review", color: C.info, value: (r) => (r.reReviewedShare == null ? null : r.reReviewedShare * 100) }],
  });
}

async function renderRuns() {
  const q = new URLSearchParams({ repo: repo.key, workflow: "reReview", days: $("f-days").value, outcome: $("r-outcome").value, limit: "30" });
  const rows = await getJson(`/api/runs?${q}`);
  table($("runs-audit"), [
    { label: "When", nowrap: true, value: (r) => r.at.replace("T", " ").slice(0, 16) },
    { label: "PR", nowrap: true, html: (r) => (r.pr ? `<a href="https://github.com/${esc(repo.repo)}/pull/${r.pr}" target="_blank" rel="noopener">#${r.pr}</a>` : "–") },
    { label: "Run", nowrap: true, html: (r) => `<a href="${esc(r.url)}" target="_blank" rel="noopener">${r.id}</a>` },
    { label: "Reason", value: (r) => r.reason },
  ], rows);
}

async function renderFindings() {
  const q = new URLSearchParams({ repo: repo.key, agent: "re-review", days: $("f-days").value, outcome: $("t-outcome").value, limit: "30" });
  const rows = await getJson(`/api/threads?${q}`);
  table($("findings-audit"), [
    { label: "When", nowrap: true, value: (r) => r.at.slice(0, 10) },
    { label: "Finding", html: (r) => `<a href="${esc(r.url)}" target="_blank" rel="noopener">#${r.pr}</a> ${esc(r.bodyStart.slice(0, 180))}` },
    { label: "Outcome", nowrap: true, value: (r) => r.outcome }, { label: "Why", value: (r) => r.why },
  ], rows);
}

async function refresh() {
  try {
    render(await getJson(`/api/re-review?${filters.query()}`));
    filters.save();
    await Promise.all([renderRuns(), renderFindings()]);
  } catch (e) {
    $("sub").innerHTML = `<span class="error">Failed to load metrics: ${esc(e.message)}</span>`;
  }
}
const refreshSoon = () => { clearTimeout(timer); timer = setTimeout(refresh, 250); };

for (const id of ["f-days", "f-lib", "f-author"]) $(id).addEventListener("change", refresh);
$("t-minutes").addEventListener("input", refreshSoon);
$("r-outcome").addEventListener("change", renderRuns);
$("t-outcome").addEventListener("change", renderFindings);
await refresh();
