// For review agents that post findings as PR conversation comments (config repos.<key>.conversationReviewers), records
// each comment's reviewed commit and the blob/tree id of every file its findings name, at that commit and at the PR's
// final head, so the analysis can tell whether follow-up commits changed them. Comparing ids (not a compare diff) stays
// correct when AutoPR branches are force-pushed. Writes data/<repo>/conversation-reviews.json:
// { comments: { <commentId>: { reviewedSha, shaSource } }, objects: { "<sha>:<path>": oid | null, "<sha>": oid | null } }.
import { readdirSync, existsSync } from "node:fs";
import { join } from "node:path";
import { rest, gql, stats } from "../github.mjs";
import { repoPaths, repoInfo, readJson, writeJson, loadConfig } from "../store.mjs";
import { reviewComments } from "../analysis/conversation.mjs";

const BATCH = 40;

export async function enrichConversationReviews({ repoKey, log = console.log }) {
  const repo = repoInfo(loadConfig(), repoKey);
  if (!repo.conversationReviewers.length) return;
  const p = repoPaths(repoKey);
  if (!existsSync(p.prs)) return;
  const out = readJson(p.conversationReviews, { comments: {}, objects: {} });
  const wanted = new Set();
  for (const f of readdirSync(p.prs).filter((x) => x.endsWith(".json"))) {
    const pr = readJson(join(p.prs, f), null);
    if (!pr?.number || (pr.state === "CLOSED" && !pr.mergedAt)) continue;
    for (const { c, runId, parsed } of reviewComments(pr, repo.conversationReviewers, repo.full)) {
      if (!out.comments[c.databaseId]?.reviewedSha) {
        let reviewedSha = parsed.reviewedSha, shaSource = reviewedSha ? "comment" : null;
        if (!reviewedSha && runId) {
          reviewedSha = (await rest(`/repos/${repo.full}/actions/runs/${runId}`))?.head_sha ?? null;
          shaSource = reviewedSha ? "run" : null;
        }
        out.comments[c.databaseId] = { reviewedSha, shaSource };
      }
      const sha = out.comments[c.databaseId].reviewedSha;
      if (!pr.mergedAt || !sha || !pr.headRefOid) continue;
      wanted.add(sha);
      for (const finding of parsed.findings) for (const file of finding.files)
        for (const ref of [sha, pr.headRefOid]) wanted.add(`${ref}:${file}`);
    }
  }
  const todo = [...wanted].filter((e) => !(e in out.objects));
  for (let i = 0; i < todo.length; i += BATCH) {
    const part = todo.slice(i, i + BATCH);
    const fields = part.map((e, j) => `o${j}: object(expression: ${JSON.stringify(e)}) { oid }`).join("\n");
    const data = await gql(`query($o:String!,$r:String!){ repository(owner:$o, name:$r) { ${fields} } }`, { o: repo.owner, r: repo.name });
    part.forEach((e, j) => { out.objects[e] = data.repository?.[`o${j}`]?.oid ?? null; });
  }
  writeJson(p.conversationReviews, out);
  log(`${repoKey}: conversation reviews for ${Object.keys(out.comments).length} comments, ${todo.length} object lookups (REST ${stats.rest}, GraphQL ${stats.gql})`);
}
