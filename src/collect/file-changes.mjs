// For review threads resolved while their anchor lines were unchanged (not outdated), checks whether the commented
// file, or a file the comment names, changed between the comment's commit and the PR's final head. Writes
// data/<repo>/file-changes.json keyed by the thread root comment's databaseId: { changed, mentionedChanged, reason }.
import { readdirSync, existsSync } from "node:fs";
import { join } from "node:path";
import { rest, stats } from "../github.mjs";
import { repoPaths, repoInfo, readJson, writeJson, loadConfig } from "../store.mjs";
import { mentionsChangedFile } from "../analysis/classify.mjs";

export async function enrichFileChanges({ repoKey, log = console.log }) {
  const repo = repoInfo(loadConfig(), repoKey);
  const p = repoPaths(repoKey);
  const base = `/repos/${repo.owner}/${repo.name}`;
  const out = readJson(p.fileChanges, {});
  const cache = readJson(p.compareCache, {});

  async function headOf(pr) {
    if (pr.headRefOid) return pr.headRefOid;
    const key = `head:${pr.number}:${pr.updatedAt}`;
    if (cache[key] === undefined) cache[key] = (await rest(`${base}/pulls/${pr.number}`))?.head?.sha ?? null;
    return cache[key];
  }
  // Compare lists every changed file on its first page, capped at 300; a capped list can't prove a file unchanged.
  async function changedFiles(baseSha, headSha) {
    const key = `${baseSha}...${headSha}`;
    if (!cache[key]) {
      const d = await rest(`${base}/compare/${baseSha}...${headSha}?per_page=1`);
      if (!d) cache[key] = { error: "compare unavailable" };
      else {
        const files = [];
        for (const f of d.files ?? []) { files.push(f.filename); if (f.previous_filename) files.push(f.previous_filename); }
        cache[key] = { files, truncated: files.length >= 300 };
      }
    }
    const c = cache[key];
    return c.error ? c : { ...c, truncated: c.truncated || c.files.length >= 300 };
  }

  if (!existsSync(p.prs)) return;
  let n = 0;
  for (const f of readdirSync(p.prs).filter((x) => x.endsWith(".json"))) {
    const pr = readJson(join(p.prs, f), null);
    if (!pr?.number || !pr.reviewThreads?.nodes || (pr.state === "CLOSED" && !pr.mergedAt)) continue;
    const targets = pr.reviewThreads.nodes.filter((t) => t.isResolved && !t.isOutdated && t.comments.nodes.length);
    if (!targets.length) continue;
    const head = await headOf(pr);
    for (const t of targets) {
      const root = t.comments.nodes[0];
      const baseSha = root.originalCommit?.oid ?? root.commit?.oid;
      if (!head || !baseSha) { out[root.databaseId] = { changed: null, reason: "missing commit" }; continue; }
      if (baseSha === head) { out[root.databaseId] = { changed: false, reason: "no commits after comment" }; continue; }
      const cmp = await changedFiles(baseSha, head);
      if (cmp.error) { out[root.databaseId] = { changed: null, reason: cmp.error }; continue; }
      const mentionedChanged = mentionsChangedFile(root.body, cmp.files);
      if (cmp.files.includes(t.path)) out[root.databaseId] = { changed: true, mentionedChanged, reason: "file changed after comment" };
      else out[root.databaseId] = cmp.truncated
        ? { changed: null, mentionedChanged, reason: "compare truncated at 300 files" }
        : { changed: false, mentionedChanged, reason: "file unchanged after comment" };
    }
    if (++n % 50 === 0) {
      writeJson(p.fileChanges, out);
      writeJson(p.compareCache, cache);
      log(`${repoKey}: PRs enriched ${n} (threads ${Object.keys(out).length})`);
    }
  }
  writeJson(p.fileChanges, out);
  writeJson(p.compareCache, cache);
  log(`${repoKey}: file changes for ${Object.keys(out).length} threads (REST calls so far ${stats.rest})`);
}
