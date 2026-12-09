// CLI: node src/cli.mjs <collect|analyze|refresh> [--repos net,js,java,python] [--skip-index] [--workflows key1,key2]
import { existsSync } from "node:fs";
import { join } from "node:path";
import { collectPrs } from "./collect/prs.mjs";
import { collectRuns, prsReferencedByRuns } from "./collect/runs.mjs";
import { enrichFileChanges } from "./collect/file-changes.mjs";
import { enrichConversationReviews } from "./collect/conversation-reviews.mjs";
import { collectAic } from "./collect/aic.mjs";
import { buildDataset } from "./analysis/dataset.mjs";
import { repoPaths, loadConfig } from "./store.mjs";

const [cmd, ...rest] = process.argv.slice(2);
const flag = (name) => rest.includes(name);
const value = (name) => { const i = rest.indexOf(name); return i >= 0 ? rest[i + 1] : null; };
const repoKeys = value("--repos")?.split(",") ?? Object.keys(loadConfig().repos);

async function collect() {
  for (const repoKey of repoKeys) {
    // Re-listing the window (one search per week) is what finds new PRs and PRs updated since the last run.
    await collectPrs({ repoKey, refreshIndex: !flag("--skip-index") });
    await collectRuns({ repoKey, keys: value("--workflows")?.split(",") ?? null });
    await collectAic({ repoKey });
    // Re-review runs can target PRs created before the window; fetch those so their reviews can be matched to runs.
    const missing = prsReferencedByRuns(repoKey, (n) => existsSync(join(repoPaths(repoKey).prs, `${n}.json`)));
    if (missing.length) await collectPrs({ repoKey, numbers: missing });
    await enrichFileChanges({ repoKey });
    await enrichConversationReviews({ repoKey });
  }
}

switch (cmd) {
  case "collect": await collect(); break;
  case "analyze": buildDataset(); break;
  case "refresh": await collect(); buildDataset(); break;
  default:
    console.log("usage: node src/cli.mjs <collect|analyze|refresh> [--repos net,js,java,python] [--skip-index] [--workflows prReReview,copilotAgentReview]");
    process.exitCode = 1;
}
