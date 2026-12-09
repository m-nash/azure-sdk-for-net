import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, existsSync } from "node:fs";
import { join, dirname } from "node:path";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";
import { spawnSync } from "node:child_process";
import { routes } from "../src/routes.mjs";
import { siteData, buildSite, pageHtml, PAGE_DIR } from "../src/site.mjs";
import { ROOT } from "../src/store.mjs";

const pr = (o) => ({ repo: "net", number: 1, url: "u", title: "t", createdAt: "2026-11-03T00:00:00Z", mergedAt: "2026-11-10T00:00:00Z",
  state: "merged", lib: "dataplane", authorKind: "human", author: "a", comments: { agent: 1, human: 0, copilot: 0 }, reReviews: 1, reviewers: 1, ...o });
const thread = (o) => ({ repo: "net", pr: 1, url: "https://github.com/o/net/pull/1#discussion_r1", path: "a.cs", line: 3, prState: "merged",
  prMergedAt: "2026-11-10T00:00:00Z", at: "2026-11-04T00:00:00Z", week: "2026-11-02", lib: "dataplane", prAuthorKind: "human", kind: "agent",
  agent: "re-review", rootClass: "auto:re-review", rootIsPrAuthor: false, severity: "yellow", isResolved: true, isOutdated: false,
  thumbsUp: 0, thumbsDown: 0, outcome: "fixed", why: "file changed after comment", bodyStart: "Pass the cancellation token", ...o });
const run = (o) => ({ id: 1, at: "2026-11-05T00:00:00Z", week: "2026-11-02", conclusion: "success", url: "https://github.com/o/net/actions/runs/1",
  pr: 1, outcome: "success", reason: "review published", aic: 100, aicAssumed: false, ...o });
const dataset = {
  generatedAt: "2026-11-20T01:00:00Z", collectedAt: "2026-11-20T00:00:00Z", windowStart: "2026-08-30T00:00:00Z",
  timeModel: { minutesPerFixedFinding: 10, copilotShare: 0.5 },
  repos: [
    { key: "net", label: ".NET", repo: "o/net", note: "", conversationReviewers: [], reReview: true, collectedAt: "2026-11-20T00:00:00Z" },
    { key: "js", label: "JS", repo: "o/js", note: "", conversationReviewers: [], reReview: false, collectedAt: "2026-11-20T02:00:00Z" },
  ],
  prs: [pr({}), pr({ number: 2, lib: "mgmt", authorKind: "bot", reReviews: 0 }), pr({ number: 3, state: "open", mergedAt: null }), pr({ repo: "js" })],
  threads: [
    thread({}), thread({ outcome: "dismissed", why: "declined", duplicatedByHumanLater: true }),
    thread({ kind: "human", agent: null, rootClass: "human", verifiedByBot: true, why: "re-review verified fix" }),
    thread({ agent: "first-pass", rootClass: "auto:copilot" }), thread({ kind: "human", agent: null, rootClass: "human", outcome: "dismissed" }),
    thread({ repo: "js", agent: "first-pass" }),
  ],
  findings: [],
  runs: {
    net: {
      reReview: [run({}), run({ id: 2, pr: 2, outcome: "failed", reason: "agent: Execute", aic: 60, detail: "log line" }),
        run({ id: 3, outcome: "exit-early", reason: "read set over size cap", aic: 0 }), run({ id: 4, outcome: "not-run", reason: "draft PR (workflow skipped)", aic: 0 })],
      firstPass: [run({ id: 9 })], provisioning: [], aicLimits: [{ at: "2026-11-01T00:00:00Z", limit: 10000 }],
    },
    js: { reReview: [], firstPass: [run({ id: 10 })], provisioning: [], aicLimits: [] },
  },
};
const get = (ds, path, query) => routes[path](ds, new URLSearchParams(query));

test("the published data gives the re-review page the same numbers as the full dataset", () => {
  const data = siteData(dataset);
  assert.deepEqual(data.repos.map((r) => r.key), ["net"]);
  // Only re-review findings and the fixes it verified are published, not the repo's other review threads.
  assert.equal(data.threads.length, 3);
  const shown = (rows) => rows.map(({ id, at, pr: n, url, reason }) => ({ id, at, pr: n, url, reason }));
  for (const query of ["days=30", "days=0", "days=0&lib=mgmt", "days=60&author=human&minutes=20"]) {
    assert.deepEqual(get(data, "/api/re-review", query), get(dataset, "/api/re-review", query), query);
    assert.deepEqual(get(data, "/api/threads", `${query}&agent=re-review`), get(dataset, "/api/threads", `${query}&agent=re-review`), query);
    assert.deepEqual(shown(get(data, "/api/runs", `${query}&outcome=failed`)), shown(get(dataset, "/api/runs", `${query}&outcome=failed`)), query);
  }
});

test("the static page answers its API calls in the browser from data.json", async (t) => {
  const out = mkdtempSync(join(tmpdir(), "site-"));
  t.after(() => rmSync(out, { recursive: true, force: true }));
  buildSite(out, { dataset });
  const dir = join(out, PAGE_DIR);
  globalThis.document = { documentElement: { hasAttribute: (name) => name === "data-static" }, getElementById: () => null };
  globalThis.fetch = async (url) => ({ ok: true, json: async () => JSON.parse(readFileSync(join(dir, String(url)), "utf8")) });
  const { getJson } = await import(pathToFileURL(join(dir, "common.js")).href);
  assert.deepEqual(await getJson("/api/re-review?days=0"), get(siteData(dataset), "/api/re-review", "days=0"));
  await assert.rejects(getJson("/api/nope"), /404/);
  assert.match(readFileSync(join(out, "index.html"), "utf8"), /url=pr-re-review\//);
});

test("the static page drops the tab to the cross-language page, which isn't published", () => {
  const html = pageHtml(readFileSync(join(ROOT, "public", "re-review.html"), "utf8"), "https://example.test/README.md");
  assert.match(html, /<html lang="en" data-static>/);
  assert.doesNotMatch(html, /<nav|nav-xl/);
  assert.match(html, /<footer class="note">.*href="https:\/\/example\.test\/README\.md"/s);
});

test("the dataset and the site build without GitHub credentials", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "no-credentials-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  // Like the workflow's build step: no token in the environment and no gh to ask for one.
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(path|gh_token|github_token)$/i.test(k)));
  Object.assign(env, { PATH: dirname(process.execPath), DASHBOARD_DATA_DIR: join(dir, "data") });
  for (const [script, ...args] of [["src/cli.mjs", "analyze"], ["src/site.mjs", join(dir, "site")]]) {
    const run = spawnSync(process.execPath, [join(ROOT, script), ...args], { env, encoding: "utf8" });
    assert.equal(run.status, 0, `${script}: ${run.stderr}`);
  }
  assert.ok(existsSync(join(dir, "site", PAGE_DIR, "data.json")));
});
