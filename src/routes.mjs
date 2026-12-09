// API route handlers shared by the Node server and the static build, where they run in the browser over data.json.
// Browser-safe: no Node imports.
import { computeMetrics, computeReReview, listThreads, listRuns, listFindings } from "./analysis/metrics.mjs";

const num = (v, d) => (v === null || v === undefined || v === "" || Number.isNaN(Number(v)) ? d : Math.max(0, Number(v)));
const common = (ds, q) => ({
  repo: ds.repos.some((r) => r.key === q.get("repo")) ? q.get("repo") : ds.repos[0].key,
  days: num(q.get("days"), 30),
});
const timeModelOf = (ds, q) => ({ ...ds.timeModel, minutesPerFixedFinding: num(q.get("minutes"), ds.timeModel.minutesPerFixedFinding) });

/** (dataset, URLSearchParams) → JSON-serializable body. `days=0` means since the window start. */
export const routes = {
  "/api/health": (ds) => ({ ok: true, generatedAt: ds.generatedAt, repos: ds.repos, prs: ds.prs.length, threads: ds.threads.length }),
  "/api/metrics": (ds, q) => computeMetrics(ds, { ...common(ds, q), lib: q.get("lib") ?? "", author: q.get("author") ?? "" }, timeModelOf(ds, q)),
  "/api/re-review": (ds, q) => computeReReview(ds, { days: common(ds, q).days, lib: q.get("lib") ?? "", author: q.get("author") ?? "" }, timeModelOf(ds, q)),
  "/api/threads": (ds, q) => listThreads(ds, { ...common(ds, q), outcome: q.get("outcome") ?? "", agent: q.get("agent") ?? "", limit: Math.min(500, num(q.get("limit"), 50)) }),
  "/api/findings": (ds, q) => listFindings(ds, { ...common(ds, q), type: q.get("type") ?? "fix", outcome: q.get("outcome") ?? "", limit: Math.min(500, num(q.get("limit"), 50)) }),
  "/api/runs": (ds, q) => listRuns(ds, { ...common(ds, q), workflow: q.get("workflow") ?? "reReview", outcome: q.get("outcome") ?? "", limit: Math.min(500, num(q.get("limit"), 50)) }),
};
