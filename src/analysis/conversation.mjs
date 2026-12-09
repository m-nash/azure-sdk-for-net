// Findings that review agents post as PR conversation comments instead of inline review threads (Java
// management-autopr-review, Python mgmt-sdk-pr-review), and whether follow-up commits fixed them. Pure functions.

const SEVERITY_RANK = { blocking: 3, warning: 2, informational: 1 };
// A finding that asks a person to confirm a deliberate change can't be "fixed"; it's tracked apart from fix requests.
const CONFIRM_RE = /\bplease confirm\b|\bconfirm (?:that |these |this |the )?[^.]*\b(?:intentional|intended|expected|acceptable)\b/i;

const plain = (s) => (s ?? "").replace(/<br\s*\/?>/gi, " ").replace(/\[([^\]]*)\]\([^)]*\)/g, "$1").replace(/[`*]/g, "").replace(/\s+/g, " ").trim();
const severityOf = (s) => {
  const v = plain(s).toLowerCase();
  return v.startsWith("block") ? "blocking" : v.startsWith("warn") ? "warning" : v.startsWith("info") ? "informational" : v || "unmarked";
};
const cells = (line) => line.trim().replace(/^\|/, "").replace(/\|$/, "").split(/(?<!\\)\|/).map((c) => c.trim());
const isFilePath = (s) => /^[\w.-]+(?:\/[\w.-]+)+$/.test(s) || /^[\w.-]+\.(?:md|xml|json|java|py|ts|js|ya?ml|toml|tsp|cs|txt)$/i.test(s);

/** Java management-autopr-review: `### Blocking|Warning|Informational` sections of "- `[RULE]` Status — `path`, text". */
function parseAutoPrReview(body) {
  const findings = [];
  let severity = null;
  for (const line of body.split("\n")) {
    const h = /^###\s+(.+?)\s*$/.exec(line);
    if (h) { severity = severityOf(h[1]); continue; }
    const m = /^\s*[-*]\s+`\[([A-Z0-9-]+)\]`\s+([A-Za-z][A-Za-z ]*?)\s+[—–-]+\s+(.*)$/.exec(line);
    if (!m || !severity) continue;
    // The location usually leads in backticks; otherwise use the first repo path the text names.
    const lead = /^`([^`]+)`/.exec(m[3])?.[1];
    const path = lead && isFilePath(lead) ? lead : /\b(sdk\/[\w./-]+\.\w+)/.exec(m[3])?.[1] ?? null;
    findings.push({ severity, rule: m[1], status: m[2].toLowerCase(), path, line: null, files: path ? [path] : [], title: m[1], text: plain(m[3]) });
  }
  return {
    reviewedSha: /Head SHA:\s*`?([0-9a-f]{7,40})/i.exec(body)?.[1] ?? null,
    decision: /Decision:\s*`?<?([^`\n>]+)/i.exec(body)?.[1].trim() ?? null,
    findings,
  };
}

/** Python mgmt-sdk-pr-review: a "| Severity | Finding | Location | Evidence | Rule | Remediation |" table, or "Findings: None". */
function parseMgmtSdkReview(body, slug) {
  const blob = new RegExp(`github\\.com/${slug.replace("/", "\\/")}/blob/([0-9a-f]{40})/([^)#\\s]+)(?:#L(\\d+))?`, "gi");
  const shaCount = new Map();
  for (const m of body.matchAll(blob)) shaCount.set(m[1], (shaCount.get(m[1]) ?? 0) + 1);
  const findings = [];
  let cols = null;
  for (const line of body.split("\n")) {
    if (/^\|\s*`?Severity`?\s*\|\s*`?Finding`?\s*\|/i.test(line)) { cols = cells(line).map((c) => plain(c).toLowerCase()); continue; }
    if (!cols) continue;
    if (!line.startsWith("|")) { cols = null; continue; }
    if (/^\|\s*:?-{3}/.test(line)) continue;
    const c = cells(line);
    const get = (name) => c[cols.indexOf(name)] ?? "";
    const links = (cell) => [...cell.matchAll(blob)].map((m) => ({ path: decodeURIComponent(m[2]), line: m[3] ? Number(m[3]) : null }));
    const at = links(get("location"))[0];
    const path = at?.path ?? (plain(get("location")).match(/^[\w./-]+$/)?.[0] ?? null);
    // A package-level location narrows to the files its evidence links to (e.g. _metadata.json).
    const evidence = links(get("evidence")).map((l) => l.path).filter((p) => !path || p.startsWith(path));
    const title = plain(get("finding"));
    findings.push({ severity: severityOf(get("severity")), rule: plain(get("rule")) || title, status: null, path, line: at?.line ?? null,
      files: at ? [at.path] : evidence.length ? [...new Set(evidence)] : path ? [path] : [], title, text: `${title}. ${plain(get("remediation"))}`.trim() });
  }
  return { reviewedSha: [...shaCount.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null, decision: null, findings };
}

/**
 * Parses a review agent's conversation comment. `slug` is "owner/repo" (to tell this repo's blob links from spec
 * links). Returns { reviewedSha, decision, findings[] } or null when the comment isn't a review (tests, status notes).
 */
export function parseReviewComment(body, slug) {
  const b = body ?? "";
  if (/^##\s+Automated management AutoPR review/m.test(b)) return parseAutoPrReview(b);
  if (/^##\s+Management SDK PR review/m.test(b)) return parseMgmtSdkReview(b, slug);
  return null;
}

const keyOf = (f) => `${f.rule.toLowerCase().replace(/[^a-z0-9]+/g, "-")}|${(f.path ?? "-").toLowerCase()}`;
const MARKER = /gh-aw-agentic-workflow:[^>]*?\bid:\s*(\d+)[^>]*?workflow_id:\s*([\w-]+)/i;

/**
 * Whether `file` differs between commit `sha` and `head`, from object ids collected as `objects["<sha>:<path>"]`
 * (blob/tree id or null when absent) and `objects["<sha>"]` (null when the commit is gone). Null when unknown.
 */
export function objectChanged(objects, sha, head, file) {
  const a = objects[`${sha}:${file}`], b = objects[`${head}:${file}`];
  if (a === undefined || b === undefined) return null;
  // A file missing at the reviewed commit only counts when that commit is still reachable.
  if (a === null && !objects[sha]) return null;
  if (a === null && b === null) return null;
  return a !== b;
}

/** A PR's conversation comments from the given gh-aw review workflows that parse as reviews, oldest first. */
export function reviewComments(pr, workflows, slug) {
  return (pr.comments?.nodes ?? [])
    .map((c) => {
      const m = c.author?.login === "github-actions" ? MARKER.exec(c.body ?? "") : null;
      if (!m || !workflows.includes(m[2])) return null;
      const parsed = parseReviewComment(c.body, slug);
      return parsed && { c, runId: m[1], workflow: m[2], parsed };
    })
    .filter(Boolean)
    .sort((a, b) => a.c.createdAt.localeCompare(b.c.createdAt));
}

/**
 * Follows each finding across a PR's review comments (oldest first: { id, url, at, reviewedSha, parsed }) and decides
 * whether it was fixed. `finalHead` is the PR's head at merge; `fileChanged(comment, file)` says whether `file` differs
 * between that comment's reviewed commit and `finalHead` (true | false | null when unknown).
 * First matching rule wins: agent marked it resolved; a later comment on a newer commit no longer lists it; the agent's
 * last report was on the merged head; follow-up commits changed (or left alone) the finding's files.
 */
export function trackFindings(comments, { prState, finalHead, fileChanged }) {
  const byKey = new Map();
  const ruleOf = (f) => keyOf(f).split("|")[0];
  comments.forEach((c, i) => {
    for (const f of c.parsed.findings) {
      let key = keyOf(f);
      // A resolution note can word its location differently; it closes the earlier finding with the same rule.
      if (f.status === "resolved" && !byKey.has(key)) {
        key = [...byKey.values()].find((e) => ruleOf(e) === ruleOf(f))?.key;
        if (!key) continue;
      }
      if (!byKey.has(key)) byKey.set(key, { ...f, key, first: i, history: [] });
      const e = byKey.get(key);
      e.history.push({ i, status: f.status ?? "reported" });
      if (SEVERITY_RANK[f.severity] > (SEVERITY_RANK[e.severity] ?? 0)) e.severity = f.severity;
    }
  });
  return [...byKey.values()].map((e) => {
    const firstComment = comments[e.first];
    const base = { severity: e.severity, rule: e.rule, title: e.title, path: e.path, line: e.line, text: e.text,
      kind: CONFIRM_RE.test(e.text) ? "confirm" : "fix", url: firstComment.url, at: firstComment.at, reports: e.history.length };
    return { ...base, ...outcomeOf(e, comments, { prState, finalHead, fileChanged }) };
  });
}

function outcomeOf(e, comments, { prState, finalHead, fileChanged }) {
  if (prState === "closed") return { outcome: "pr-abandoned", why: "PR closed without merging" };
  if (e.history.some((h) => h.status === "resolved")) return { outcome: "fixed", why: "agent marked it resolved" };
  const lastIndex = e.history[e.history.length - 1].i;
  const last = comments[lastIndex];
  if (comments.slice(lastIndex + 1).some((c) => c.reviewedSha && last.reviewedSha && c.reviewedSha !== last.reviewedSha))
    return { outcome: "fixed", why: "no longer reported after a later commit" };
  if (prState === "open") return { outcome: "open", why: "PR still open" };
  if (!last.reviewedSha) return { outcome: "unknown", why: "reviewed commit unknown" };
  if (finalHead && finalHead.startsWith(last.reviewedSha)) return { outcome: "not-fixed", why: "still reported at the merged head" };
  if (!e.files.length) return { outcome: "unknown", why: "names no file (e.g. the PR description), so commits can't show a fix" };
  const changed = e.files.map((f) => fileChanged(last, f));
  if (changed.some((x) => x === true)) return { outcome: "fixed", why: "file changed in a follow-up commit" };
  if (changed.every((x) => x === false)) return { outcome: "not-fixed", why: "file unchanged after the finding" };
  return { outcome: "unknown", why: "follow-up changes not collected" };
}
