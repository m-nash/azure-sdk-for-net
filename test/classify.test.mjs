import { test } from "node:test";
import assert from "node:assert/strict";
import {
  actorClass, replySignals, threadOutcome, markDuplicates, failureReason, classifyReReviewRuns, mentionsChangedFile, libraryType,
} from "../src/analysis/classify.mjs";

const bot = (login) => ({ login, __typename: "Bot" });
const user = (login) => ({ login, __typename: "User" });
const marker = (wf) => `<!-- gh-aw-agentic-workflow: X, engine: copilot, workflow_id: ${wf}, run: https://x/actions/runs/1 -->`;

test("actorClass separates the review agents, other bots and humans", () => {
  assert.equal(actorClass(bot("copilot-pull-request-reviewer")), "auto:copilot");
  // Inline re-review comments carry no marker; the parent review body identifies the workflow.
  assert.equal(actorClass(bot("github-actions"), "🟡 finding", `Re-review at abc\n${marker("pr-re-review")}`), "auto:re-review");
  // Any gh-aw review workflow is an agent, whatever the repo names it.
  assert.equal(actorClass(bot("github-actions"), marker("mgmt-review")), "auto:mgmt-review");
  assert.equal(actorClass(bot("github-actions"), "CI summary"), "bot:github-actions");
  assert.equal(actorClass(user("azure-sdk")), "bot:azure-sdk");
  // A Copilot tag line on a person's comment still counts as human.
  assert.equal(actorClass(user("m-nash"), "Thanks, fixed.\n\n---\n🤖 m-nash-copilot"), "human");
});

test("threadOutcome follows the documented rule order", () => {
  const sig = (replies) => replySignals(replies);
  const none = sig([]);
  const base = { prState: "merged", isResolved: false, isOutdated: false, signals: none, fileChange: undefined };
  assert.equal(threadOutcome({ ...base, prState: "closed", isOutdated: true }).outcome, "pr-abandoned");
  assert.equal(threadOutcome({ ...base, signals: sig([{ cls: "auto:re-review", body: "Verified at 5ea21f5. Resolving." }]) }).outcome, "fixed");
  assert.equal(threadOutcome({ ...base, isResolved: true, signals: sig([{ cls: "human", body: "Thanks, fixed in d0fa9d2." }]) }).outcome, "fixed");
  assert.equal(threadOutcome({ ...base, isOutdated: true }).why, "commented lines changed");
  assert.equal(threadOutcome({ ...base, isResolved: true, fileChange: { changed: true } }).why, "resolved after file changed");
  // The fix landed in a file the comment names (e.g. a CHANGELOG entry requested on a .cs line).
  assert.equal(threadOutcome({ ...base, isResolved: true, fileChange: { changed: false, mentionedChanged: true } }).outcome, "fixed");
  assert.equal(threadOutcome({ ...base, isResolved: true, signals: sig([{ cls: "human", body: "Good point, tracked in issue #65008." }]) }).outcome, "deferred");
  // A decline wins over an outdated anchor: the author said no, even if nearby lines moved.
  const declined = sig([{ cls: "human", body: "I looked into it and I've left the wording as is." }]);
  assert.equal(threadOutcome({ ...base, isResolved: true, isOutdated: true, signals: declined }).outcome, "dismissed");
  // The latest stance wins: pushback followed by a fix is a fix.
  const reconsidered = sig([{ cls: "human", body: "This is expected." }, { cls: "human", body: "Addressed in f3126d7eb19 after all." }]);
  assert.equal(threadOutcome({ ...base, isResolved: true, signals: reconsidered }).outcome, "fixed");
  assert.equal(threadOutcome({ ...base, isResolved: true, fileChange: { changed: false } }).why, "resolved, file unchanged");
  assert.equal(threadOutcome({ ...base, prState: "open" }).outcome, "open");
  // main requires resolved threads, so an unresolved thread on a merged PR was merged over: no fix.
  assert.deepEqual(threadOutcome(base), { outcome: "dismissed", why: "merged with no response (rule bypassed)" });
  assert.equal(threadOutcome({ ...base, postedAfterMerge: true }).outcome, "after-merge");
});

test("markDuplicates links a later human comment to the auto finding it repeats", () => {
  const threads = [
    { rootClass: "auto:copilot", rootIsPrAuthor: false, path: "a.cs", line: 10, at: "2026-11-01T00:00:00Z", url: "auto",
      body: "`ExpireOn` was renamed to `ExpiresOn`, which breaks consumers of the released model." },
    { rootClass: "human", rootIsPrAuthor: false, path: "a.cs", line: 12, at: "2026-11-02T00:00:00Z", url: "human",
      body: "Renaming `ExpireOn` is a breaking change for the GA model." },
    { rootClass: "human", rootIsPrAuthor: false, path: "b.cs", line: 12, at: "2026-11-02T00:00:00Z", url: "other",
      body: "Please add a test for the retry path." },
  ];
  markDuplicates(threads);
  assert.deepEqual([threads[1].dupeOf?.url, threads[1].dupeOf?.humanAfterAuto], ["auto", true]);
  assert.equal(threads[0].duplicatedByHumanLater, true);
  assert.equal(threads[2].dupeOf, undefined);
});

test("failureReason buckets guard, export and validation failures", () => {
  const ev = (job, step, error, before = []) => ({ failures: [{ job, step, context: [{ error, before }] }] });
  assert.equal(failureReason(ev("validate_agent_output", "Validate terminal agent output", "Agent reported incomplete work or unavailable tools/data")), "agent reported incomplete work");
  assert.equal(failureReason(ev("safe_outputs", "Require complete re-review coverage before publishing", "Process completed with exit code 1.",
    ["The pull request head moved from a to b during the re-review; refusing stale publication."])), "guard: PR head moved during run");
  assert.equal(failureReason(ev("agent", "Export changed-file patches for the re-review", "Process completed with exit code 1.")), "export: failed to export patches");
  assert.equal(failureReason(undefined), "unknown (no failed job recorded)");
});

test("classifyReReviewRuns counts only published reviews as success", () => {
  const run = (id, conclusion, extra = {}) => ({ id, run_attempt: 1, status: "completed", conclusion, event: "pull_request",
    created_at: "2026-11-10T00:00:00Z", head_sha: `h${id}`, display_title: `Re-review PR #7 at h${id}`, html_url: `u${id}`, ...extra });
  const jobs = (agent) => ({ attempt: 1, jobs: [{ name: "agent", attempt: 1, conclusion: agent }] });
  const runs = [
    run(1, "success"), run(2, "success"), run(3, "success"), run(4, "failure"),
    run(5, "skipped", { head_sha: "h1", event: "pull_request_target" }), // twin of run 1
    run(6, "skipped", { head_sha: "draft" }),
    run(7, "success"), run(8, "failure"),
  ];
  const out = classifyReReviewRuns(
    { runs, jobs: { 1: jobs("success"), 2: jobs("success"), 3: jobs("skipped"), 4: jobs("failure"),
      7: { attempt: 1, jobs: [{ name: "activation", attempt: 1, conclusion: "skipped" }, { name: "agent", attempt: 1, conclusion: "skipped" }] } },
      evidence: { 3: { sizeGate: "Skipping the re-review: its read set is 1,315,333 characters" },
        4: { failures: [{ job: "validate_agent_output", step: "x", context: [{ error: "Agent reported incomplete work", before: [] }] }] } } },
    { publishedRunIds: new Set(["1"]), knownPrs: new Set([7]) });
  const byId = Object.fromEntries(out.map((r) => [r.id, `${r.outcome}: ${r.reason}`]));
  assert.deepEqual(byId, {
    1: "success: review published",
    2: "exit-early: no review (noop / stale head)",
    3: "exit-early: read set over size cap",
    4: "failed: agent reported incomplete work",
    6: "not-run: draft PR (workflow skipped)",
    7: "exit-early: not activated (pre-activation check, e.g. pusher permission)",
    8: "failed: workflow could not start (no jobs ran)",
  });
});

test("mentionsChangedFile matches files a comment names directly or by kind", () => {
  const body = "🟡 The new `RequestPriority` option is missing from the release notes; add a Features Added entry.";
  assert.equal(mentionsChangedFile(body, ["sdk/storage/Azure.Storage.Queues/CHANGELOG.md"]), true);
  assert.equal(mentionsChangedFile(body, ["sdk/storage/Azure.Storage.Queues/src/QueueClient.cs"]), false);
  assert.equal(mentionsChangedFile("See `ContainerServiceMachineData.cs:19`.", ["sdk/x/src/Custom/ContainerServiceMachineData.cs"]), true);
});

test("libraryType recognizes each language's management-plane package naming", () => {
  const kind = (...paths) => libraryType(paths.map((path) => ({ path })));
  assert.equal(kind("sdk/compute/Azure.ResourceManager.Compute/src/a.cs"), "mgmt");
  assert.equal(kind("sdk/compute/azure-resourcemanager-compute/src/main/A.java"), "mgmt");
  assert.equal(kind("sdk/compute/azure-mgmt-compute/azure/mgmt/compute/a.py"), "mgmt");
  assert.equal(kind("sdk/compute/arm-compute/src/a.ts"), "mgmt");
  assert.equal(kind("sdk/storage/storage-blob/src/a.ts", "common/config/rush/pnpm-lock.yaml"), "dataplane");
  assert.equal(kind("sdk/storage/azure-storage-blob/a.py", "sdk/compute/azure-mgmt-compute/a.py"), "mixed");
});
