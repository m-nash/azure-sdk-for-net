// Pure classification rules: who wrote a comment, what happened to a review thread, and how a workflow run ended.
// Everything here is deterministic and side-effect free so it can be unit tested and reused by another dashboard.

const MACHINE_USERS = new Set(["azure-sdk", "azure-sdk-automation", "azure-sdk-bot", "msftbot", "msftgits", "azclibot", "ghost"]);
const GHAW_MARKER = /gh-aw-agentic-workflow:[^>]*?workflow_id:\s*([\w-]+)/i;
// A person ran a review locally and had an agent post it; these stay human, flagged for the AI-assisted share.
export const TAG_LINE = /🤖\s*[\w.-]*copilot|generated (?:by|with|using) (?:github )?copilot|posted (?:by|via) (?:github )?copilot|copilot cli|via copilot|\bco-?authored with copilot/i;
export const FIX_RE = /\b(fixed|fix(?:ed)? in|done|addressed|updated|changed (?:it|this|to)|good catch|nice catch|great catch|applied|thanks,? (?:fixed|updated|done)|will fix|resolved in|removed|renamed|added (?:a |the )?test)\b/i;
export const DECLINE_RE = /\b(by design|intentional(?:ly)?|won'?t fix|not (?:an? )?(?:issue|problem|concern|bug)|not applicable|false positive|disagree|(?:left|leave|leaving|keep|keeping) (?:it|this|that|the [\w-]+(?: [\w-]+)?) (?:as[- ]is|unchanged)|as[- ]is\b|not needed|unnecessary|out of scope|(?:this|that|it) is (?:fine|correct|expected|intended)|works as (?:intended|expected|designed)|no change(?:s)? (?:is |are )?needed|not going to change|won'?t change|doesn'?t apply|does not apply|not relevant|irrelevant|not valid|incorrect suggestion|copilot is wrong|hallucinat|pre-?existing)/i;
// The finding stands but the fix lands elsewhere or later; neither a fix in this PR nor a rejected comment.
export const DEFER_RE = /\b(tracked (?:in|by|with|as)|follow[- ]?up|separate (?:pr|issue|change)|future (?:pr|change)|later pr|address (?:this |it )?(?:later|separately|in a)|(?:filed|opened|created|logged) (?:an? )?(?:issue|bug|work item)|will be (?:handled|addressed|fixed) (?:in|by|later))/i;
export const VERIFY_RE = /\b(verified at|addressed at head|fixed at head|is fixed|now (?:reads|handles|checks)|resolving\.?$)/im;
export const REOPEN_RE = /\b(reopen|re-open|unresolv|still (?:applies|applicable|present|not addressed)|not addressed|was resolved without)/i;
export const COMMAND_RE = /^\s*\/(azp|check-enforcer|copilot|run|retest|merge|ready)\b/i;
const SHA_RE = /\b[0-9a-f]{7,40}\b/;
const RULE_LINK = /(repository-rules|naming-rules|review-quality)\.md#([\w-]+)/i;

export function ghawWorkflow(body) {
  const m = GHAW_MARKER.exec(body ?? "");
  if (m) return m[1];
  if (/Re-reviewed by Pull Request Re-Review/i.test(body ?? "")) return "pr-re-review";
  return null;
}

/**
 * Classifies a comment or review author. `reviewBody` is the parent review's body, which carries the gh-aw marker
 * for inline comments that don't repeat it themselves.
 * Returns "auto:copilot" | "auto:re-review" | "auto:<gh-aw workflow>" | "bot:<login>" | "human".
 */
export function actorClass(author, body = "", reviewBody = "") {
  if (!author) return "bot:ghost";
  const login = author.login;
  if (login === "copilot-pull-request-reviewer") return "auto:copilot";
  if (login === "github-actions") {
    // Any gh-aw agentic workflow that posts review comments is an agent; their names vary by repo (archie, sentinel, ...).
    const wf = ghawWorkflow(body) ?? ghawWorkflow(reviewBody);
    if (wf === "pr-re-review") return "auto:re-review";
    if (wf) return `auto:${wf}`;
    return "bot:github-actions";
  }
  if (login === "Copilot" || login === "copilot-swe-agent") return "bot:copilot-agent";
  if (author.__typename === "Bot" || MACHINE_USERS.has(login) || /\[bot\]$|-bot$|bot$/i.test(login)) return `bot:${login}`;
  return "human";
}
export const isAuto = (cls) => cls.startsWith("auto:");
export const isHuman = (cls) => cls === "human";
// Dashboard vocabulary: "agent" = automation, "human" = a person's own comment, "copilot" = a person posting with a
// Copilot tag line (human + agent).
export const reviewerKind = (cls, aiAssisted) => (isAuto(cls) ? "agent" : isHuman(cls) ? (aiAssisted ? "copilot" : "human") : null);
/** Agent sub-name: "first-pass" (GitHub's native code review), "re-review", or the gh-aw workflow's name. */
export const agentName = (cls) => (cls === "auto:copilot" ? "first-pass" : cls === "auto:re-review" ? "re-review" : cls.replace(/^auto:/, ""));

export function weekOf(ts) {
  const d = new Date(ts);
  const day = (d.getUTCDay() + 6) % 7; // Monday-based weeks
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() - day)).toISOString().slice(0, 10);
}

export function severityOf(body) {
  const b = (body ?? "").trimStart();
  if (b.startsWith("🔴")) return "red";
  if (b.startsWith("🟡")) return "yellow";
  if (b.startsWith("ℹ")) return "info";
  return "unmarked";
}
export const ruleOf = (body) => RULE_LINK.exec(body ?? "")?.[0] ?? null;

/** Library kind from changed paths, across languages' package naming (Azure.ResourceManager.*, azure-mgmt-*, arm-*, ...). */
export function libraryType(files) {
  const kinds = {};
  for (const { path } of files) {
    let k = "other";
    const m = /^sdk\/[^/]+\/([^/]+)\//.exec(path);
    if (m) k = /^(Azure\.ResourceManager|azure-resourcemanager|azure-mgmt-|arm-)/i.test(m[1]) ? "mgmt" : /^Azure\.Provisioning/i.test(m[1]) ? "provisioning" : "dataplane";
    else if (/^(eng|\.github|common|tools|doc)\//i.test(path) || !path.includes("/")) k = "engsys";
    kinds[k] = (kinds[k] ?? 0) + 1;
  }
  const libs = Object.keys(kinds).filter((k) => !["engsys", "other"].includes(k));
  if (libs.length > 1) return "mixed";
  if (libs.length === 1) return libs[0];
  return kinds.engsys ? "engsys" : "other";
}

/** Reply signals for a thread: `replies` are { cls, body } objects after the root comment, oldest first. */
export function replySignals(replies) {
  const human = replies.filter((r) => isHuman(r.cls));
  // The latest stated stance wins: an author can push back first and fix after more discussion. Within one reply a
  // decline outranks fix wording ("by design ... updated the doc" keeps the code as is).
  let stance = null;
  for (const r of human) {
    if (DECLINE_RE.test(r.body)) stance = "decline";
    else if (DEFER_RE.test(r.body)) stance = "defer";
    else if (FIX_RE.test(r.body) || (SHA_RE.test(r.body) && /fix|commit|address|update|chang/i.test(r.body))) stance = "fix";
  }
  return {
    humanReplies: human.length,
    stance,
    verifiedByBot: replies.some((r) => r.cls === "auto:re-review" && VERIFY_RE.test(r.body)),
    reopenedByBot: replies.some((r) => r.cls === "auto:re-review" && REOPEN_RE.test(r.body)),
  };
}

/**
 * Decides what happened to a review thread. Rules are applied in priority order and the matching rule is returned as
 * `why` so every classification can be audited.
 * prState: "merged" | "closed" | "open"; fileChange: { changed, mentionedChanged } for resolved, non-outdated threads,
 * where `changed` is whether the commented file changed after the comment and `mentionedChanged` whether a file the
 * comment names (CHANGELOG, README, tests, ...) did. postedAfterMerge: the comment arrived after the PR merged.
 */
export function threadOutcome({ prState, isResolved, isOutdated, signals, fileChange, postedAfterMerge = false }) {
  const s = signals;
  const declined = s.stance === "decline";
  if (prState === "closed") return { outcome: "pr-abandoned", why: "PR closed without merge" };
  if (postedAfterMerge) return { outcome: "after-merge", why: "posted after the PR merged" };
  if (s.verifiedByBot) return { outcome: "fixed", why: "re-review verified fix" };
  if (s.stance === "fix") return { outcome: "fixed", why: "reply says fixed" };
  if (s.stance === "defer") return { outcome: "deferred", why: "reply defers to a follow-up" };
  if (isOutdated && !declined) return { outcome: "fixed", why: "commented lines changed" };
  if (isResolved && fileChange?.changed === true && !declined) return { outcome: "fixed", why: "resolved after file changed" };
  if (isResolved && fileChange?.mentionedChanged === true && !declined) return { outcome: "fixed", why: "resolved after a file it names changed" };
  if (declined) return { outcome: "dismissed", why: "reply declines" };
  if (isResolved && fileChange?.changed === false) return { outcome: "dismissed", why: "resolved, file unchanged" };
  if (isResolved) return { outcome: "dismissed", why: "resolved, lines unchanged (file change unknown)" };
  if (prState === "open") return { outcome: "open", why: "PR open" };
  // main requires resolved threads before merging, so an unresolved thread on a merged PR means a maintainer merged
  // over it: the comment produced no fix.
  return { outcome: "dismissed", why: s.humanReplies ? "merged with the discussion unresolved (rule bypassed)" : "merged with no response (rule bypassed)" };
}
export const DECIDED = new Set(["fixed", "deferred", "dismissed"]);

/** Whether any file changed after the comment is one the comment names, directly or by kind (changelog, readme, tests). */
export function mentionsChangedFile(body, changedFiles) {
  const text = (body ?? "").toLowerCase();
  const base = (p) => p.split("/").pop().toLowerCase();
  return changedFiles.some((p) => {
    const b = base(p);
    if (b === "changelog.md" && /changelog|release notes/.test(text)) return true;
    if (b === "readme.md" && /\breadme\b/.test(text)) return true;
    if (/(^|\/)tests?\//i.test(p) && /\b(add|missing|cover|regression)\b[^.]{0,40}\btests?\b|\btests? (?:for|that|covering)\b/.test(text)) return true;
    return b.length >= 8 && text.includes(b);
  });
}

const tokens = (s) => new Set((s ?? "").toLowerCase().replace(/<!--[\s\S]*?-->/g, " ").match(/[a-z_][a-z0-9_.]{2,}/g) ?? []);
const codeIds = (s) => new Set([...(s ?? "").matchAll(/`([^`\n]{2,80})`/g)].map((m) => m[1].toLowerCase()));
const jaccard = (a, b) => { let i = 0; for (const x of a) if (b.has(x)) i++; return i / Math.max(1, a.size + b.size - i); };

/**
 * Flags human reviewer threads that repeat an auto finding on the same PR: same file and within five lines with some
 * textual overlap, or strong overlap anywhere in the file. `threads` items need { rootClass, rootIsPrAuthor, path,
 * line, at, body, url }. Sets `dupeOf` on the human thread and `duplicatedByHumanLater` / `duplicatesEarlierHuman`
 * on the matched auto thread.
 */
export function markDuplicates(threads) {
  const autos = threads.filter((t) => isAuto(t.rootClass)).map((t) => ({ t, tok: tokens(t.body), ids: codeIds(t.body) }));
  for (const h of threads.filter((t) => isHuman(t.rootClass) && !t.rootIsPrAuthor)) {
    const htok = tokens(h.body), hids = codeIds(h.body);
    let best = null;
    for (const a of autos) {
      if (a.t.path !== h.path) continue;
      const near = a.t.line != null && h.line != null && Math.abs(a.t.line - h.line) <= 5;
      const sim = jaccard(htok, a.tok);
      const sharedIds = [...hids].some((x) => a.ids.has(x));
      const score = sim + (sharedIds ? 0.2 : 0) + (near ? 0.15 : 0);
      if (((near && (sim >= 0.12 || sharedIds)) || sim >= 0.3) && (!best || score > best.score)) best = { a: a.t, score, sim };
    }
    if (!best) continue;
    const humanAfterAuto = h.at > best.a.at;
    h.dupeOf = { url: best.a.url, cls: best.a.rootClass, sim: Number(best.sim.toFixed(2)), humanAfterAuto };
    if (humanAfterAuto) best.a.duplicatedByHumanLater = true;
    else best.a.duplicatesEarlierHuman = true;
  }
}

/** Maps a failed run's log evidence to a reason bucket. */
export function failureReason(ev) {
  const f = ev?.failures?.[0];
  if (!f) return "unknown (no failed job recorded)";
  const text = f.context.map((c) => [...c.before, c.error].join(" ")).join(" ");
  const job = f.job, step = f.step ?? "";
  if (job === "validate_agent_output" || /incomplete work|report_incomplete/i.test(text)) return "agent reported incomplete work";
  if (/helpers changed between export and publication/i.test(text)) return "guard: helpers changed mid-run";
  if (/head moved|refusing stale|no longer matches the pull request head/i.test(text)) return "guard: PR head moved during run";
  if (/Coverage line/i.test(text)) return "guard: coverage line missing/incomplete";
  if (/exported patches; missing|did not read every changed file/i.test(text)) return "guard: changed files not fully read";
  if (/changed files, but the pull request has|GitHub listed \d+ of/i.test(text)) return "guard/export: changed-file count mismatch";
  if (/review threads, but the pull request had/i.test(text)) return "guard: thread count changed";
  if (/must submit exactly one submit_pull_request_review|partial re-review must not be published/i.test(text)) return "guard: review submission invalid";
  if (/base branch does not contain the re-review exporter/i.test(text)) return "export: base branch predates helpers";
  if (/Export changed-file patches/i.test(step)) return "export: failed to export patches";
  if (/Checkout PR branch/i.test(step) || /ERR_PERMISSION|Refusing PR checkout/i.test(text)) return "checkout/permission failure";
  if (/lock file/i.test(step)) return "workflow lock file out of date";
  if (/Execute GitHub Copilot CLI/i.test(step) || job === "agent")
    return /timed? ?out|exceeded the maximum execution time|cancell/i.test(text) ? "agent timed out" : "agent execution failed";
  if (job === "detection") return "threat detection failed";
  if (job === "safe_outputs") return "publishing (safe outputs) failed";
  return `${job}${step ? `: ${step}` : ""}`;
}

const runBase = (r) => ({ id: r.id, at: r.created_at, week: weekOf(r.created_at), conclusion: r.conclusion, url: r.html_url });

/**
 * Classifies pr-re-review runs. A run counts as success only when its review was published (a github-actions review
 * carrying the run's id); a green run whose agent never ran, or ran without publishing, exited early.
 * Returns rows with outcome: success | exit-early | failed | cancelled | not-run | replay | success-unverified.
 */
export function classifyReReviewRuns({ runs, jobs, evidence }, { publishedRunIds, knownPrs }) {
  const out = [];
  const realHeads = new Set(runs.filter((r) => r.conclusion !== "skipped").map((r) => r.head_sha));
  for (const r of runs) {
    if (r.status !== "completed") continue;
    const pr = Number(/PR #(\d+)/.exec(r.display_title ?? "")?.[1] ?? r.pull_requests?.[0] ?? 0) || null;
    const b = { ...runBase(r), pr };
    if (r.event === "workflow_dispatch") { out.push({ ...b, outcome: "replay", reason: "replay (workflow_dispatch)" }); continue; }
    if (r.conclusion === "skipped") {
      if (realHeads.has(r.head_sha)) continue; // the skipped twin of a real run for the same push
      out.push({ ...b, outcome: "not-run", reason: "draft PR (workflow skipped)" });
      continue;
    }
    if (r.conclusion === "action_required") { out.push({ ...b, outcome: "not-run", reason: "awaiting fork approval" }); continue; }
    if (r.conclusion === "cancelled") { out.push({ ...b, outcome: "cancelled", reason: "cancelled" }); continue; }
    const ev = evidence[r.id];
    const latest = (jobs[r.id]?.jobs ?? []).filter((j) => j.attempt === r.run_attempt);
    const agent = latest.find((j) => j.name === "agent");
    if (r.conclusion === "success") {
      if (!agent || agent.conclusion === "skipped") {
        const activation = latest.find((j) => j.name === "activation");
        if (ev?.sizeGate) out.push({ ...b, outcome: "exit-early", reason: "read set over size cap", detail: ev.sizeGate });
        else if (ev?.activation?.some((l) => /exceed|limit/i.test(l))) out.push({ ...b, outcome: "exit-early", reason: "daily AI-credit limit reached", detail: ev.activation[0] });
        else if (activation?.conclusion === "skipped") out.push({ ...b, outcome: "exit-early", reason: "not activated (pre-activation check, e.g. pusher permission)" });
        else out.push({ ...b, outcome: "exit-early", reason: "agent skipped" });
      } else if (publishedRunIds.has(String(r.id))) out.push({ ...b, outcome: "success", reason: "review published" });
      else if (pr && !knownPrs.has(pr)) out.push({ ...b, outcome: "success-unverified", reason: "PR not collected" });
      else out.push({ ...b, outcome: "exit-early", reason: "no review (noop / stale head)" });
      continue;
    }
    out.push({ ...b, outcome: "failed", reason: latest.length ? failureReason(ev) : NO_JOBS });
  }
  return out;
}
const NO_JOBS = "workflow could not start (no jobs ran)";

/** Classifies native Copilot review (or other non-gh-aw) runs from their conclusion and failure evidence. */
export function classifySimpleRuns({ runs, jobs = {}, evidence }, { label }) {
  const out = [];
  for (const r of runs) {
    if (r.status !== "completed") continue;
    const b = { ...runBase(r), workflow: label, pr: r.pull_requests?.[0] ?? null };
    if (r.conclusion === "success") out.push({ ...b, outcome: "success", reason: "completed" });
    else if (r.conclusion === "skipped") out.push({ ...b, outcome: "exit-early", reason: "skipped" });
    else if (r.conclusion === "cancelled") out.push({ ...b, outcome: "cancelled", reason: "cancelled" });
    else if (r.conclusion === "action_required") out.push({ ...b, outcome: "not-run", reason: "awaiting approval" });
    else {
      const ran = (jobs[r.id]?.jobs ?? []).some((j) => j.attempt === r.run_attempt);
      out.push({ ...b, outcome: "failed", reason: ran ? failureReason(evidence[r.id]) : NO_JOBS });
    }
  }
  return out;
}

