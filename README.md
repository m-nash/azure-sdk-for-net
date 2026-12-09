# pr-re-review efficacy dashboard

**Live: https://m-nash.github.io/azure-sdk-for-net/pr-re-review/**

How well the `pr-re-review` agentic workflow in [Azure/azure-sdk-for-net](https://github.com/Azure/azure-sdk-for-net)
works: how often its runs publish a review, exit early or fail (and why), what it costs in AI Credits, what happened
to its findings, the fixes it verified, and how many merged PRs got a re-review.

This branch holds only the dashboard. It is this fork's default branch because GitHub runs scheduled workflows only
from the default branch; the SDK code is on `master` and upstream.

## How it updates

`.github/workflows/pr-re-review-dashboard.yml` runs nightly at 10:23 UTC, on pushes to this branch, and on demand
(**Actions → pr-re-review dashboard → Run workflow**):

1. Restores the raw collector cache from the `data.tar.gz` asset of the `pr-re-review-dashboard-data` release
   (`tools/data-store.mjs`).
2. Collects what changed in Azure/azure-sdk-for-net since the last run: PRs and their review threads, pr-re-review runs
   with their job and log evidence, and the workflow's AI-credit accounting.
3. Saves the cache back to the release, also after a failed collection, so the next run resumes where this one stopped.
4. Builds the static site (`src/site.mjs`): the page, the modules it runs and a `data.json` with only what the page
   reads. The page runs the same route handlers as the local server (`src/routes.mjs`), in the browser.
5. Deploys the site to GitHub Pages.

If collection fails, the run fails (GitHub emails whoever last changed the workflow) and the site keeps its previous
data. Collection uses the workflow's own token, whose 1,000 REST calls an hour cover a nightly refresh; when a
`DASHBOARD_TOKEN` repository secret is set (a fine-grained token with read-only access to public repositories), it is
used instead. It all runs free: Actions on standard runners and Pages cost nothing for public repositories.

## Run it locally

Requires Node 22 or later and an authenticated `gh` CLI. There are no npm dependencies.

```shell
node tools/data-store.mjs restore --repo m-nash/azure-sdk-for-net   # start from the published cache
node src/cli.mjs refresh --repos net --workflows prReReview         # collect what changed, then build the dataset
node src/site.mjs site                                              # the static site, in site/
npm start                                                           # or the server: http://127.0.0.1:3000/re-review
npm test
```

The data folder is `DASHBOARD_DATA_DIR`, by default `%LOCALAPPDATA%\code-review-efficacy-dashboard\data` (on Linux and
macOS, `~/.local/share/code-review-efficacy-dashboard/data`). Collecting from an empty folder takes about 7,000 REST
calls, which is why the workflow keeps its cache.

## Definitions

**Range.** Run numbers cover runs started in the range. Finding, verified-fix and coverage numbers cover PRs merged
in the range: open PRs are still collecting comments, and PRs closed without merging are mostly abandoned AutoPRs.
Ranges end when the data was collected. Data starts on 2026-08-30 (`windowStart` in `config.json`); pr-re-review
started running on 2026-10-14. Days and weeks the range cuts short are drawn faded.

**Runs.** A run succeeds when it publishes a review (a `github-actions` review carrying the run id). It exits early
when its agent never ran (read set over the size cap, AI-credit limit, pre-activation check) or ran without publishing
(`noop`, stale head). Failed runs are grouped by the failed job, step and log error. Pushes to draft PRs, the skipped
`pull_request_target` twin of each push and manual replays aren't counted. Runs follow the library and PR author
filters through their PR.

**Library type** comes from changed paths under `sdk/<service>/<package>/`: `Azure.ResourceManager.*` is management
plane, `Azure.Provisioning.*` is provisioning, other packages are data plane, and several kinds in one PR is mixed. A
PR that changes no package is engsys when it changes `eng/`, `.github/`, `common/`, `tools/`, `doc/` or root files, and
other otherwise.

**Finding outcome.** A finding is an inline review thread pr-re-review started. First matching rule wins:

1. A later re-review replied that the fix is verified → `fixed`
2. The latest reply from a person says it was fixed → `fixed`; defers it (tracked in an issue, follow-up PR) →
   `deferred`
3. The commented lines changed (outdated), the commented file changed after the comment, or a file the comment names
   (CHANGELOG, README, tests) changed, and nobody declined → `fixed`
4. The latest reply declines (by design, not applicable, pre-existing, ...), the thread was resolved with no change,
   or the PR merged with the thread still unresolved (`main` requires resolved threads, so a maintainer merged over
   it) → `dismissed without a fix`

The fixed rate is fixed ÷ findings with one of these outcomes.

**Fixes verified by re-review** are review threads, whoever started them, where a later re-review replied that the fix
is verified. They're grouped by whose comment it was: an agent's (re-review itself, GitHub's first-pass Copilot
review), a person's, or a person's posted with a Copilot tag line (`copilot`).

**Hours saved.** Every re-review finding that got fixed saves the minutes per fixed finding (10 by default; adjustable
on the page). A finding a person also raised on their own, before or after the agent, saves nobody's time and isn't
credited. Per week = the range's total ÷ its length in weeks. Nothing is subtracted for cost.

**AI Credits (cost).** pr-re-review's activation job runs a daily guardrail that logs the AI Credits (AIC) of every
run in the previous 24 hours, computed from each run's `usage` artifact. The collector reads the latest run's
activation log in each 12-hour block, so every run is seen at least once; runs no log covered, or that the guardrail
could only count at the per-run cap, are measured from their own usage artifact. Runs that never started cost
nothing. Daily cost goes by the day a run started, split by how it ended; replays count, since they spend credits
too. *Per published review* = all runs' credits ÷ reviews published. AIC is the workflow's own estimate, not
provider billing.

## Maintaining

This branch is exported from the dashboard's working copy, which also holds a cross-language dashboard that isn't
published: `node tools/export-re-review.mjs <checkout of this branch>`. Make changes there and re-export; a push to
this branch republishes the site.
