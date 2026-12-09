import { test } from "node:test";
import assert from "node:assert/strict";
import { parseReviewComment, trackFindings } from "../src/analysis/conversation.mjs";

const javaBody = (sha, lines) => `## Automated management AutoPR review

- Head SHA: \`${sha}\`
- Decision: human attention requested

${lines.join("\n")}

> Automated management AutoPR review by Management AutoPR Review. Advisory only.`;

const breaking = (status) => `- \`[MGMT-BREAKING]\` ${status} — \`sdk/x/azure-resourcemanager-x/CHANGELOG.md\`, release 1.3.0, removes public models. Please confirm these GA breaking changes are intentional before release.`;
const overlap = (status) => `- \`[MGMT-API-VERSION-OVERLAP]\` ${status} — \`sdk/x/azure-resourcemanager-x/pom.xml\`, two packages ship API version 2026-01-01.`;

test("parseReviewComment reads Java AutoPR review sections, statuses and paths", () => {
  const p = parseReviewComment(javaBody("a".repeat(40), [
    "### Blocking", overlap("New"),
    "### Warning", breaking("Carried forward"),
    "- `[MGMT-RELEASE-PLAN]` New — PR description: no accepted `Release Plan` link.",
    "- `[MGMT-LIST-RETURN]` New — `Org.listWorkspaces()` in sdk/x/azure-resourcemanager-x/src/main/java/OrgImpl.java returns a page.",
    "### Informational", "- `[MGMT-API-VERSION]` New — `sdk/x/azure-resourcemanager-x/CHANGELOG.md`, records API version.",
  ]), "Azure/azure-sdk-for-java");
  assert.equal(p.reviewedSha, "a".repeat(40));
  assert.equal(p.decision, "human attention requested");
  assert.deepEqual(p.findings.map((f) => [f.severity, f.rule, f.status, f.path]), [
    ["blocking", "MGMT-API-VERSION-OVERLAP", "new", "sdk/x/azure-resourcemanager-x/pom.xml"],
    ["warning", "MGMT-BREAKING", "carried forward", "sdk/x/azure-resourcemanager-x/CHANGELOG.md"],
    ["warning", "MGMT-RELEASE-PLAN", "new", null],
    // A leading code reference that isn't a file falls back to the file the text names.
    ["warning", "MGMT-LIST-RETURN", "new", "sdk/x/azure-resourcemanager-x/src/main/java/OrgImpl.java"],
    ["informational", "MGMT-API-VERSION", "new", "sdk/x/azure-resourcemanager-x/CHANGELOG.md"],
  ]);
});

test("parseReviewComment reads the Python findings table and skips non-review comments", () => {
  const sha = "b".repeat(40), base = "c".repeat(40);
  const link = (s, path, line) => `https://github.com/Azure/azure-sdk-for-python/blob/${s}/${path}${line ? `#L${line}` : ""}`;
  const body = `## Management SDK PR review

| Severity | Finding | Location | Evidence | Rule | Remediation |
| --- | --- | --- | --- | --- | --- |
| \`Blocking\` | README quickstart omits \`subscription_id\` | [README.md#L39](${link(sha, "sdk/r/azure-mgmt-r/README.md", 39)}) | sample is stale | README CODE SNIPPETS | Pass \`subscription_id\`. |
| Blocking | API versions changed | \` sdk/r/azure-mgmt-r \` | [old](${link(base, "sdk/r/azure-mgmt-r/_metadata.json")}) vs [new](${link(sha, "sdk/r/azure-mgmt-r/_metadata.json")}) | API-version drift | Restore the mapping. |

### Review summary
[_version.py](${link(sha, "sdk/r/azure-mgmt-r/azure/mgmt/r/_version.py", 9)})`;
  const p = parseReviewComment(body, "Azure/azure-sdk-for-python");
  assert.equal(p.reviewedSha, sha);
  assert.deepEqual(p.findings.map((f) => [f.severity, f.rule, f.path, f.line, f.files]), [
    ["blocking", "README CODE SNIPPETS", "sdk/r/azure-mgmt-r/README.md", 39, ["sdk/r/azure-mgmt-r/README.md"]],
    ["blocking", "API-version drift", "sdk/r/azure-mgmt-r", null, ["sdk/r/azure-mgmt-r/_metadata.json"]],
  ]);
  assert.deepEqual(parseReviewComment("## Management SDK PR review\n\n**Findings:** None.", "Azure/azure-sdk-for-python").findings, []);
  assert.equal(parseReviewComment("Test comment please ignore", "Azure/azure-sdk-for-python"), null);
});

test("trackFindings decides fixed from agent status, later reports and follow-up commits", () => {
  const slug = "Azure/azure-sdk-for-java";
  const c = (id, sha, lines) => ({ id, url: `u${id}`, at: `2026-11-0${id}T00:00:00Z`, reviewedSha: sha, parsed: parseReviewComment(javaBody(sha, lines), slug) });
  const outcome = (comments, opts) => Object.fromEntries(trackFindings(comments, { prState: "merged", ...opts }).map((f) => [f.rule, [f.outcome, f.why, f.kind]]));

  // The agent marks a finding resolved, or stops reporting it on a newer commit.
  assert.deepEqual(outcome([c(1, "s1", ["### Warning", breaking("New"), "### Blocking", overlap("New")]),
    c(2, "s2", ["### Warning", breaking("Resolved")])], { finalHead: "s2", fileChanged: () => null }), {
    "MGMT-BREAKING": ["fixed", "agent marked it resolved", "confirm"],
    "MGMT-API-VERSION-OVERLAP": ["fixed", "no longer reported after a later commit", "fix"],
  });
  // A resolution note worded without the original location still closes that finding instead of adding one.
  const moved = trackFindings([c(1, "s1", ["### Blocking", overlap("New")]),
    c(2, "s2", ["### Blocking", "- `[MGMT-API-VERSION-OVERLAP]` Resolved — The synchronized commit keeps one API version. No further action."])],
  { prState: "merged", finalHead: "s2", fileChanged: () => null });
  assert.deepEqual(moved.map((f) => [f.rule, f.outcome, f.why]), [["MGMT-API-VERSION-OVERLAP", "fixed", "agent marked it resolved"]]);
  // Still reported when the agent reviewed the merged head.
  assert.deepEqual(outcome([c(1, "s1", ["### Blocking", overlap("New")])], { finalHead: "s1", fileChanged: () => null }),
    { "MGMT-API-VERSION-OVERLAP": ["not-fixed", "still reported at the merged head", "fix"] });
  // Later commits the agent didn't review: whether the finding's file changed decides.
  const once = [c(1, "s1", ["### Blocking", overlap("New")])];
  assert.equal(outcome(once, { finalHead: "s9", fileChanged: () => true })["MGMT-API-VERSION-OVERLAP"][0], "fixed");
  assert.deepEqual(outcome(once, { finalHead: "s9", fileChanged: () => false })["MGMT-API-VERSION-OVERLAP"],
    ["not-fixed", "file unchanged after the finding", "fix"]);
  assert.equal(outcome(once, { finalHead: "s9", fileChanged: () => null })["MGMT-API-VERSION-OVERLAP"][0], "unknown");
  assert.equal(outcome(once, { prState: "closed", finalHead: "s9", fileChanged: () => null })["MGMT-API-VERSION-OVERLAP"][0], "pr-abandoned");
});
