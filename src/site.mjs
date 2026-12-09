// Builds the static pr-re-review dashboard (for GitHub Pages): the page and the modules it runs in the browser, plus a
// data.json holding only what the page reads. Usage: node src/site.mjs [outDir] (default <data>/site).
import { mkdirSync, readFileSync, writeFileSync, copyFileSync, rmSync } from "node:fs";
import { join, resolve, dirname } from "node:path";
import { pathToFileURL } from "node:url";
import { ROOT, DATA, paths, readJson } from "./store.mjs";

export const PAGE_DIR = "pr-re-review";
const FILES = ["public/re-review.js", "public/charts.js", "public/common.js", "public/styles.css",
  "src/routes.mjs", "src/analysis/metrics.mjs", "src/analysis/classify.mjs"];

const pick = (keys) => (o) => Object.fromEntries(keys.filter((k) => o[k] !== undefined).map((k) => [k, o[k]]));
// The fields computeReReview, listThreads and listRuns read, and the audit tables show.
const PR = pick(["repo", "number", "state", "createdAt", "mergedAt", "lib", "authorKind", "reReviews"]);
const THREAD = pick(["repo", "pr", "url", "at", "prState", "prMergedAt", "kind", "agent", "outcome", "why", "severity", "bodyStart",
  "verifiedByBot", "duplicatedByHumanLater", "duplicatesEarlierHuman", "dupeOf", "thumbsUp", "thumbsDown"]);
const RUN = pick(["id", "at", "url", "pr", "outcome", "reason", "aic", "aicAssumed"]);

/** The slice of the dataset the re-review page reads: the pr-re-review repo's PRs, runs, re-review findings and verified fixes. */
export function siteData(ds) {
  const repo = ds.repos.find((r) => r.reReview);
  if (!repo) throw new Error("No repo in the dataset runs pr-re-review.");
  const runs = ds.runs[repo.key] ?? {};
  return {
    generatedAt: ds.generatedAt, collectedAt: repo.collectedAt ?? ds.collectedAt, windowStart: ds.windowStart, timeModel: ds.timeModel,
    repos: [repo],
    prs: ds.prs.filter((p) => p.repo === repo.key).map(PR),
    threads: ds.threads.filter((t) => t.repo === repo.key && ((t.kind === "agent" && t.agent === "re-review") || t.verifiedByBot)).map(THREAD),
    findings: [],
    runs: { [repo.key]: { reReview: (runs.reReview ?? []).map(RUN), aicLimits: runs.aicLimits ?? [] } },
  };
}

/** The re-review page in static mode: no server, and no tab to the cross-language page, which isn't published. */
export function pageHtml(html, sourceUrl = null) {
  let out = html.replace(/<html\b([^>]*)>/, "<html$1 data-static>").replace(/\s*<nav class="tabs">[\s\S]*?<\/nav>/, "");
  if (sourceUrl) out = out.replace("</main>", `</main>\n<footer class="note">Refreshed nightly from public GitHub data. `
    + `<a href="${sourceUrl}">How the numbers are computed</a>.</footer>`);
  if (!out.includes("data-static") || out.includes('id="nav-xl"')) throw new Error("public/re-review.html no longer matches the static build.");
  return out;
}

const REDIRECT = `<!doctype html>
<meta charset="utf-8">
<meta http-equiv="refresh" content="0; url=${PAGE_DIR}/">
<title>pr-re-review efficacy</title>
<a href="${PAGE_DIR}/">pr-re-review efficacy</a>
`;

export function buildSite(outDir, { dataset = readJson(paths.dataset, null), sourceUrl = null } = {}) {
  if (!dataset) throw new Error(`No dataset at ${paths.dataset}; run analyze first.`);
  const dir = join(resolve(outDir), PAGE_DIR);
  rmSync(dir, { recursive: true, force: true });
  for (const f of FILES) {
    const to = join(dir, f.replace(/^public\//, ""));
    mkdirSync(dirname(to), { recursive: true });
    copyFileSync(join(ROOT, f), to);
  }
  writeFileSync(join(dir, "index.html"), pageHtml(readFileSync(join(ROOT, "public", "re-review.html"), "utf8"), sourceUrl));
  const data = siteData(dataset);
  writeFileSync(join(dir, "data.json"), JSON.stringify(data));
  writeFileSync(join(resolve(outDir), "index.html"), REDIRECT);
  return { dir, collectedAt: data.collectedAt, prs: data.prs.length, threads: data.threads.length, runs: data.runs[data.repos[0].key].reReview.length };
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { GITHUB_SERVER_URL: server, GITHUB_REPOSITORY: repo, GITHUB_REF_NAME: ref } = process.env;
  const sourceUrl = server && repo && ref ? `${server}/${repo}/blob/${ref}/README.md` : null;
  console.log(buildSite(process.argv[2] ?? join(DATA, "site"), { sourceUrl }));
}
