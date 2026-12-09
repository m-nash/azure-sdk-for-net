// Enumerates a repo's PRs created since config.windowStart and caches each PR's review data in data/<repo>/prs/<n>.json.
// A cached PR is refetched only when GitHub reports a newer updatedAt than the cached copy.
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { gql, stats, iso } from "../github.mjs";
import { repoPaths, repoInfo, readJson, writeJson, loadConfig } from "../store.mjs";

const THREADS_PAGE = 50;
const THREAD_COMMENTS = 40;
const BATCH = 8;

const actor = "login __typename";
const commentFields = `databaseId author { ${actor} } createdAt updatedAt body outdated
  pullRequestReview { databaseId } replyTo { databaseId } originalCommit { oid } commit { oid }
  reactionGroups { content reactors { totalCount } }`;
const threadFields = `id isResolved isOutdated path line startLine originalLine originalStartLine diffSide subjectType
  resolvedBy { ${actor} }
  comments(first: ${THREAD_COMMENTS}) { totalCount pageInfo { hasNextPage endCursor } nodes { ${commentFields} } }`;
const reviewFields = `databaseId author { ${actor} } authorAssociation state submittedAt createdAt commit { oid } body
  comments(first: 0) { totalCount }`;
const timelineFields = `__typename
  ... on ReadyForReviewEvent { createdAt actor { ${actor} } }
  ... on ConvertToDraftEvent { createdAt actor { ${actor} } }
  ... on ReviewRequestedEvent { createdAt actor { ${actor} } requestedReviewer { __typename ... on User { login } ... on Bot { login } ... on Team { slug } } }
  ... on ReviewRequestRemovedEvent { createdAt requestedReviewer { __typename ... on User { login } ... on Bot { login } ... on Team { slug } } }
  ... on HeadRefForcePushedEvent { createdAt afterCommit { oid } }
  ... on MergedEvent { createdAt actor { ${actor} } }
  ... on ClosedEvent { createdAt actor { ${actor} } }
  ... on ReopenedEvent { createdAt actor { ${actor} } }
  ... on ReviewDismissedEvent { createdAt actor { ${actor} } review { databaseId } }`;
const timelineTypes = `[READY_FOR_REVIEW_EVENT, CONVERT_TO_DRAFT_EVENT, REVIEW_REQUESTED_EVENT, REVIEW_REQUEST_REMOVED_EVENT,
  HEAD_REF_FORCE_PUSHED_EVENT, MERGED_EVENT, CLOSED_EVENT, REOPENED_EVENT, REVIEW_DISMISSED_EVENT]`;
const prFields = `number title url createdAt updatedAt closedAt mergedAt isDraft state baseRefName headRefName headRefOid
  isCrossRepository author { ${actor} } authorAssociation additions deletions changedFiles
  labels(first: 30) { nodes { name } }
  files(first: 100) { totalCount pageInfo { hasNextPage endCursor } nodes { path additions deletions } }
  commits(first: 100) { totalCount pageInfo { hasNextPage endCursor }
    nodes { commit { oid committedDate authoredDate messageHeadline author { name user { login } } } } }
  reviews(first: 100) { totalCount pageInfo { hasNextPage endCursor } nodes { ${reviewFields} } }
  reviewThreads(first: ${THREADS_PAGE}) { totalCount pageInfo { hasNextPage endCursor } nodes { ${threadFields} } }
  comments(first: 100) { totalCount pageInfo { hasNextPage endCursor } nodes { databaseId author { ${actor} } createdAt body
    reactionGroups { content reactors { totalCount } } } }
  timelineItems(first: 100, itemTypes: ${timelineTypes}) { totalCount pageInfo { hasNextPage endCursor } nodes { ${timelineFields} } }`;

async function fetchBatch(repo, numbers) {
  const parts = numbers.map((n, i) => `p${i}: pullRequest(number: ${n}) { ${prFields} }`).join("\n");
  const data = await gql(`query($o:String!,$r:String!){ rateLimit { cost remaining resetAt }
    repository(owner:$o, name:$r) { ${parts} } }`, { o: repo.owner, r: repo.name });
  return { prs: numbers.map((_, i) => data.repository?.[`p${i}`] ?? null), rate: data.rateLimit, errors: data.__errors };
}

// Follows pagination for any connection that overflowed its first page. The first 100 files and commits are enough
// for library classification, and generated PRs can have thousands, so those two are not paged.
async function completePr(repo, pr) {
  const n = pr.number;
  const subs = {
    reviews: reviewFields,
    comments: `databaseId author { ${actor} } createdAt body reactionGroups { content reactors { totalCount } }`,
    timelineItems: timelineFields,
  };
  for (const [field, sub] of Object.entries(subs)) {
    let conn = pr[field];
    while (conn?.pageInfo?.hasNextPage) {
      const d = await gql(`query($o:String!,$r:String!,$n:Int!,$c:String){ repository(owner:$o,name:$r){ pullRequest(number:$n){
        ${field}(first: 100, after: $c${field === "timelineItems" ? `, itemTypes: ${timelineTypes}` : ""}) { pageInfo { hasNextPage endCursor } nodes { ${sub} } } } } }`,
        { o: repo.owner, r: repo.name, n, c: conn.pageInfo.endCursor });
      const next = d.repository.pullRequest[field];
      pr[field].nodes.push(...next.nodes);
      conn = next;
    }
    if (pr[field]) pr[field].pageInfo = { hasNextPage: false };
  }
  let tconn = pr.reviewThreads;
  while (tconn?.pageInfo?.hasNextPage) {
    const d = await gql(`query($o:String!,$r:String!,$n:Int!,$c:String){ repository(owner:$o,name:$r){ pullRequest(number:$n){
      reviewThreads(first: ${THREADS_PAGE}, after: $c) { pageInfo { hasNextPage endCursor } nodes { ${threadFields} } } } } }`,
      { o: repo.owner, r: repo.name, n, c: tconn.pageInfo.endCursor });
    const next = d.repository.pullRequest.reviewThreads;
    pr.reviewThreads.nodes.push(...next.nodes);
    tconn = next;
  }
  for (const t of pr.reviewThreads?.nodes ?? []) {
    let cconn = t.comments;
    while (cconn.pageInfo.hasNextPage) {
      const d = await gql(`query($id:ID!,$c:String){ node(id:$id){ ... on PullRequestReviewThread {
        comments(first: 100, after: $c) { pageInfo { hasNextPage endCursor } nodes { ${commentFields} } } } } }`,
        { id: t.id, c: cconn.pageInfo.endCursor });
      t.comments.nodes.push(...d.node.comments.nodes);
      cconn = d.node.comments;
    }
  }
  return pr;
}

// Lists PRs newest first from the repository's own connection rather than search, which caps results at 1,000 and is
// not guaranteed for a GitHub Actions token querying another repository.
async function buildIndex(repo, p, windowStart, log) {
  const now = new Date();
  const prs = [];
  let after = null;
  let pages = 0;
  do {
    const d = await gql(`query($o:String!,$r:String!,$a:String){ repository(owner:$o, name:$r) {
      pullRequests(first: 100, after: $a, orderBy: { field: CREATED_AT, direction: DESC }) {
        pageInfo { hasNextPage endCursor } nodes { number createdAt updatedAt } } } }`, { o: repo.owner, r: repo.name, a: after });
    const conn = d.repository.pullRequests;
    const inWindow = conn.nodes.filter((x) => x.createdAt >= windowStart);
    prs.push(...inWindow);
    after = inWindow.length === conn.nodes.length && conn.pageInfo.hasNextPage ? conn.pageInfo.endCursor : null;
    if (++pages % 10 === 0 || !after) log(`${repo.key} index: ${prs.length} PRs created since ${windowStart.slice(0, 10)}`);
  } while (after);
  prs.sort((a, b) => a.number - b.number);
  writeJson(p.prIndex, { builtAt: iso(now), repo: repo.full, windowStart, prs }, true);
  return prs;
}

/**
 * Fetches review data for one repo's PRs in the window (or for explicit `numbers`), skipping cached PRs that haven't
 * changed. Rebuilds the PR index when `refreshIndex` is set or no index exists yet.
 */
export async function collectPrs({ repoKey, refreshIndex = false, numbers = null, log = console.log }) {
  const cfg = loadConfig();
  const repo = repoInfo(cfg, repoKey);
  const p = repoPaths(repoKey);
  mkdirSync(p.prs, { recursive: true });
  const list = numbers
    ? numbers.map((n) => ({ number: Number(n), updatedAt: "9999" }))
    : refreshIndex || !existsSync(p.prIndex)
      ? await buildIndex(repo, p, cfg.windowStart, log)
      : readJson(p.prIndex, { prs: [] }).prs;
  const todo = list.filter((x) => {
    const cached = readJson(join(p.prs, `${x.number}.json`), null);
    return !cached || cached.updatedAt < x.updatedAt;
  });
  log(`${repoKey}: PRs listed ${list.length}; to fetch ${todo.length}`);
  let done = 0;
  for (let i = 0; i < todo.length; i += BATCH) {
    const nums = todo.slice(i, i + BATCH).map((x) => x.number);
    const { prs, rate, errors } = await fetchBatch(repo, nums);
    if (errors) log(`${repoKey} batch ${nums.join(",")} errors: ${JSON.stringify(errors).slice(0, 300)}`);
    for (const pr of prs) {
      if (!pr) continue;
      await completePr(repo, pr);
      pr.fetchedAt = iso(new Date());
      writeJson(join(p.prs, `${pr.number}.json`), pr);
    }
    done += nums.length;
    if ((i / BATCH) % 10 === 0 || done === todo.length)
      log(`${repoKey}: fetched ${done}/${todo.length} (batch cost ${rate?.cost}, graphql remaining ${rate?.remaining})`);
  }
  return { listed: list.length, fetched: done, graphqlCalls: stats.gql };
}
