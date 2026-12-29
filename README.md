# automerge-gate

A single required check that gates **Enable Auto Merge** on every CI run that lands on a PR.

## Why

GitHub's branch protection / rulesets ask you to list each required status check by name. That list is fragile:

- Renovate / Dependabot bring in checks from external GitHub Apps that come and go.
- Monorepos use path filters, so a workflow may be skipped on some PRs and present on others.
- Adding a new workflow file means rewriting the ruleset.

automerge-gate replaces that list with **one aggregated check**. You register only that single check (`automerge-gate/all-passed`) as the required check in your ruleset. When a maintainer clicks Enable Auto Merge, the action waits for every check on the PR — across workflow files, across GitHub Apps — then reports the verdict (in private mode, as a commit status on the head SHA; in public mode, via the gate job's exit code). GitHub's native auto-merge takes the PR from there.

- Related: [Is it possible to require all GitHub Actions tasks to pass without enumerating them? · community · Discussion #26733](https://github.com/orgs/community/discussions/26733)
- Migrating from merge-gatekeeper? See the [migration guide](docs/migration-from-merge-gatekeeper.md).
- Specifications (Product, Requirements, Design): [docs/products/automerge-gate/product.md](docs/products/automerge-gate/product.md).

## How it works

automerge-gate ships in two modes, with different gate-signal mechanics. Pick the one that matches your repository's fork-PR posture (see [Usage](#usage) for the trade-offs).

### Private mode

Cost-optimized: PRs without merge intent skip polling so runner minutes are saved. The action writes the aggregated verdict as a commit status via the legacy Commit Status API.

```mermaid
sequenceDiagram
    participant U as Maintainer
    participant A as automerge-gate (action)
    participant PR as Pull Request

    U->>PR: open / push
    Note over A: action skips (no merge intent)
    Note over PR: required check at "Expected — Waiting for status to be reported" → merge blocked

    U->>PR: Enable Auto Merge or Approve
    A->>A: poll every other check on the PR

    alt all checks pass
        A->>PR: POST commit status → success
        PR->>PR: GitHub auto-merge → merged
    else any check fails
        A->>PR: POST commit status → failure
        Note over PR: merge blocked
    end
```

1. A PR is opened. There's no merge intent yet, so the action skips without writing a status. The required check stays at GitHub's default `Expected — Waiting for status to be reported`, which keeps the PR blocked.
2. The maintainer clicks **Enable Auto Merge**, _or_ a reviewer with write access submits an **Approve** review. The action enters polling mode and watches every other check on the PR.
3. The action polls every other check on the PR, applying any `ignore-checks` filters.
4. After polling, the action writes the aggregated verdict (`state: success` or `failure`) as a commit status on the head SHA, keyed by the configured `context`. GitHub's required-check evaluation looks up the same `(SHA, context)` pair, so the verdict turns the required check green or red immediately.
5. GitHub's native auto-merge fires when the required check turns green.

If Auto Merge is already enabled when you push a new commit, the gate re-evaluates the new SHA automatically — no need to disable→enable. Commit status is keyed by `(SHA, context)`, so there's no per-SHA cleanup: each push targets a fresh SHA whose status starts blank until the gate posts a verdict.

If your team uses an Approve review to mean "looks good" rather than "ready to merge", remove `pull_request_review` from the workflow's `on:` triggers. The gate then only enters polling mode when Auto Merge is explicitly enabled.

### Public mode

Fork-aware: `GITHUB_TOKEN` is read-only on fork PRs, so the gate signal is the gate **job's** own auto-created check_run conclusion. The job runs on every triggering event and always polls; there is no skip path.

```mermaid
sequenceDiagram
    participant PR as Pull Request
    participant J as gate job
    participant A as automerge-gate (action)

    PR->>J: workflow triggered (always)
    Note over J: job's check_run = required-check context (job name matches)
    J->>A: action starts → polls every other check on the PR

    alt all checks pass
        A->>J: exit 0
        J->>PR: job's check_run → success
        PR->>PR: GitHub auto-merge → merged
    else any check fails
        A->>J: exit non-zero
        J->>PR: job's check_run → failure
        Note over PR: merge blocked
    end
```

1. The PR is opened (or pushed to). The workflow always triggers. GitHub Actions auto-creates a check_run named after the gate job (e.g. `automerge-gate/all-passed`) — that check_run is the required-check signal.
2. The action polls every other check on the PR, applying any `ignore-checks` filters.
3. After polling, the action exits 0 (success) or non-zero (failure). The job's check_run conclusion follows the exit code, and GitHub treats it as the required check's verdict.
4. GitHub's native auto-merge fires when the required check turns green.

The action does not write its own check_run in this mode (the JOB's auto-created one is the gate). Read-only `checks: read` plus `actions: read` is sufficient. `actions: read` lets the action list workflow runs, which it uses to ignore [cancelled runs replaced by a newer run](#cancelled-runs-replaced-by-a-newer-run) and to resolve `workflow` rules.

Note: GitHub rulesets only support AND across required checks (no OR / conditional logic), so this action is the place where "all of these checks across workflows must pass" is expressed as a single check.

## Usage

Setup is five steps: pick a mode, add the workflow file, register the required check in the ruleset, allow auto-merge in repository settings, then click Enable Auto Merge on a PR. Run them in order — Step 5 won't show the button until Step 4 is done, and the required check from Step 3 only gates merges once a workflow run reports it.

### Step 1: Pick a mode

Choose based on whether your repository accepts external fork PRs.

- Private mode (cost-optimized) — internal-only repos that do not receive external fork PRs. The action writes the aggregated verdict as a commit status via the legacy Commit Status API. PRs without merge intent skip polling entirely so runner minutes are saved.
- Public mode (fork-aware) — repos that accept fork PRs. `GITHUB_TOKEN` is read-only on fork PRs, so the gate signal is the gate job's own check_run conclusion. The job runs on every triggering event and always polls.

|                               | private                            | public                 |
| ----------------------------- | ---------------------------------- | ---------------------- |
| `pull_request_review` trigger | yes                                | no                     |
| Job `name:`                   | (default)                          | matches required check |
| Permissions                   | `statuses: write` + `checks: read` + `actions: read` | `checks: read` + `actions: read` |
| API write of aggregate        | yes (commit status)                | no (job exit code)     |
| Skip on no merge intent       | yes (saves runner minutes)         | no (always polls)      |

### Step 2: Add the workflow file

Create `.github/workflows/automerge-gate.yaml` using the YAML for the mode picked in Step 1.

#### Private mode

```yaml
name: automerge-gate

on:
  pull_request:
    types: [opened, synchronize, reopened, auto_merge_enabled]
  pull_request_review:
    types: [submitted]

jobs:
  gate:
    if: >-
      github.event_name != 'pull_request_review' ||
      github.event.review.state == 'approved'
    concurrency:
      group: ${{ github.workflow }}-${{ github.ref }}
      cancel-in-progress: true
    runs-on: ubuntu-latest
    timeout-minutes: 10
    permissions:
      statuses: write
      checks: read
      pull-requests: read
      actions: read
    steps:
      - uses: pkgdeps/automerge-gate@v5.2.1
        with:
          gate-mode: 'private'
          context: 'automerge-gate/all-passed'
```

The `pull_request_review.state == 'approved'` clause filters out non-Approve review submissions (`commented`, `changes_requested`) at the job level, so the runner doesn't even spin up for those. GitHub's `on:` block can filter activity types but not review state, so the filter has to live in the job's `if:`. Keeping `concurrency` on the `gate` job is intentional: a skipped review submission never enters the concurrency group, so it cannot cancel an in-progress gate. Eligible events still cancel older polling jobs for the same PR.

When a `synchronize`, `opened`, or `reopened` event fires without an active merge intent (no Auto Merge enabled, no sticky write-permission Approve), the action exits cleanly without writing a status. The required check stays at GitHub's `Expected` state and merge stays blocked, but no polling burns runner minutes.

#### Public mode

```yaml
name: automerge-gate

on:
  pull_request:
    types: [opened, synchronize, reopened, auto_merge_enabled]

concurrency:
  group: ${{ github.workflow }}-${{ github.ref }}
  cancel-in-progress: true

jobs:
  gate:
    name: automerge-gate/all-passed # must match the required check in your ruleset
    runs-on: ubuntu-latest
    timeout-minutes: 10
    permissions:
      checks: read
      pull-requests: read
      actions: read
    steps:
      - uses: pkgdeps/automerge-gate@v5.2.1
        with:
          gate-mode: 'public'
```

In public mode, the job's `name:` _is_ the required-check context — GitHub Actions creates a check_run with that name when the job starts, and its conclusion is what the required check evaluates. The action polls every triggering event (no skip path) because the read-only token can't write a "waiting" signal anyway, and a skipped job would let an unfinished PR slip through merge.

### Step 3: Register the required check

Open Settings → Rules → Rulesets (or Branches → Branch protection) and add a rule that requires the check `automerge-gate/all-passed`.

> [!WARNING]
> The autocomplete only lists checks that have already run on this repo, so the dropdown is empty on first setup. Type `automerge-gate/all-passed` by hand — both rulesets and branch protection accept any name. Once the gate runs on a PR, it shows up in the dropdown.

This single required check is now the only thing standing between a PR and merge. Any check that lands on the PR — Renovate, Codecov, your own workflows — gets aggregated into it.

### Step 4: Allow auto-merge

Open Settings → General → Pull Requests and tick **Allow auto-merge**. Without this the _Enable Auto Merge_ button doesn't show up on PRs, so Step 5 has nothing to click.

### Step 5: Enable Auto Merge on a PR

1. Get the PR ready (review, fix, etc.).
2. Click **Enable Auto Merge**.
3. The gate job runs, polls every check on the PR, then exits with `success` (or fails the job on aggregated failure).
4. On success, GitHub's native auto-merge fires immediately and merges the PR. On failure, auto-merge is blocked; fix and push again — as long as Auto Merge stays enabled, the gate re-evaluates the new SHA on every push.

> [!IMPORTANT]
> The action does **not** expose a timeout input. The job-level `timeout-minutes` is the only bound on how long the polling loop runs, and you should treat it as part of the action's configuration. There are no two timeouts to keep in sync — just one. If your CI runs longer than 10 minutes, raise `timeout-minutes` accordingly.

## Inputs

| name                    | required | default                     | description                                                                                                                                                                                                                                                                                                          |
| ----------------------- | -------- | --------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `gate-mode`             | **yes**  | (none)                      | `private` / `public`. `private` = action writes the aggregated commit status via the legacy Commit Status API (token needs `statuses: write` + `checks: read`). `public` = gate signal is the JOB's own check_run conclusion; the job's `name:` must match the required-check context (token can be `checks: read`). Either mode also requires `actions: read` to recognise [cancelled runs replaced by a newer run](#cancelled-runs-replaced-by-a-newer-run) and to use `workflow` rules in `ignore-checks`. |
| `context`               | no       | `automerge-gate/all-passed` | Aggregated commit status context. **`gate-mode: private` only** — must match the required check in your ruleset. Ignored when `gate-mode: public` (the job name is the signal).                                                                                                                                      |
| `poll-interval-seconds` | no       | `30`                        | How often to re-fetch check status                                                                                                                                                                                                                                                                                   |
| `ignore-checks`         | no       | `[]`                        | JSONC array of rules to exclude check_runs from aggregation. Each rule is `{ app?, workflow?, name? }`; fields are AND-evaluated and every field is a glob (`*` / `?`). See [Examples](#examples).                                                                                                                   |
| `poll-on-stacked-pull-requests` | no  | `false`                     | **`gate-mode: private` only.** `true` = a pull request in a GitHub stack polls on every `opened` / `synchronize` / `reopened` / `stacked` event (and `labeled` / `unlabeled` when the workflow lists them), without waiting for merge intent. See [Stacked pull requests](#stacked-pull-requests). Ignored when `gate-mode: public` (it always polls). |
| `token`                 | no       | `${{ github.token }}`       | GitHub token used to read checks and, in `gate-mode: private`, write the aggregated commit status. The status is attributed to this token's identity, so a GitHub App installation token makes that App the source of the status. See [Security model](#security-model). |

There is **no `timeout-seconds` input on purpose** — timeout is delegated entirely to the job's `timeout-minutes` so there's a single source of truth. See the IMPORTANT note in the Usage section above.

### Examples

#### `ignore-checks`

`ignore-checks` is a JSONC array of rules. Each rule is an object with optional fields:

| field      | matches against                             | notes                                                                                                                                                                                       |
| ---------- | ------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `app`      | The originating GitHub App's slug           | Internally the action reads the slug from the check_run's `app` field. See [Discovering what to ignore](#discovering-what-to-ignore) below for the inspection command.                      |
| `workflow` | Basename of the workflow file               | GitHub Actions only; third-party Checks (no workflow file) never match a rule with `workflow` set. **Requires the workflow's token to have `actions: read` permission** — the action resolves each run's workflow path via the Actions API, and without that scope the lookup returns `null` so the rule never matches. |
| `name`     | `check_run.name`                            | This is `jobs.<key>.name` (or `jobs.<key>` if `name:` is omitted), **not** the `<workflow> / <job>` string the UI shows.                                                                    |

Within a single rule, all present fields must match (AND); absent fields are wildcards. Every field is a glob — `*` matches any run of characters, `?` matches one character. Across rules, the action excludes a check_run if **any** rule matches.

JSONC means standard JSON plus `//` / `/* */` comments and trailing commas — so this is legal:

```yaml
with:
  ignore-checks: |
    [
      { "app": "dependabot" },                                  // ignore everything from dependabot
      { "app": "renovate" },
      { "name": "optional-*" },                                 // glob across all workflows / apps
      { "app": "xcode-cloud", "name": "Build *" },              // only xcode-cloud's build jobs
      { "workflow": "ci-go.yaml", "name": "lint" },             // only ci-go.yaml's lint job (GitHub Actions)
    ]
```

#### Discovering what to ignore

The schema is shaped to mirror `gh api ... | jq` output, so you can inspect a PR's checks and paste the rows you want to ignore directly into `ignore-checks`.

```bash
gh api --paginate --slurp "repos/{owner}/{repo}/commits/{sha}/check-runs" \
  | jq '[.[].check_runs[] | { app: .app.slug, name } | with_entries(select(.value != null))]'
```

`--slurp` cannot be combined with `gh`'s built-in `--jq`, so the pipe to an external `jq` is intentional. `--slurp` collects all paginated pages into one array; the `jq` expression then flattens `.check_runs[]` across pages so the result is a single rule list rather than one array per page.

This emits one `{ app, name }` row per check_run. Pick the rows you want to silence and paste them into `ignore-checks` as-is — each row is already a valid rule:

```yaml
with:
  ignore-checks: |
    [
      { "app": "github-actions", "name": "optional-flaky" },
      { "app": "xcode-cloud", "name": "Build (release)" }
    ]
```

When the same `name` repeats across rows, those are separate check_runs from different workflows whose job names happen to collide — a common monorepo pattern:

```json
[
  { "app": "github-actions", "name": "check" },
  { "app": "github-actions", "name": "check" },
  { "app": "github-actions", "name": "gate" },
  { "app": "github-actions", "name": "check" }
]
```

To ignore one of them but not the others, add a `workflow` field to disambiguate. The `workflow` field is not in the inspection command above, but you can join in the workflow path via `check_suite_id` with a second `gh api` call against `/actions/runs?head_sha={sha}`:

```bash
SHA=...
runs=$(gh api --paginate --slurp "repos/{owner}/{repo}/actions/runs?head_sha=$SHA" \
  | jq 'map(.workflow_runs[]) | map({ (.check_suite_id|tostring): (.path | split("/") | last) }) | add')

gh api --paginate --slurp "repos/{owner}/{repo}/commits/$SHA/check-runs" \
  | jq --argjson runs "$runs" '[
      .[].check_runs[]
      | { app: .app.slug, workflow: $runs[.check_suite.id|tostring], name }
      | with_entries(select(.value != null))
    ]'
```

`workflow` is `null` (and therefore dropped from the row) for third-party Checks that don't originate from a GitHub Actions workflow. The second call requires the same `actions: read` token scope that the action itself uses for `workflow` rules. Paste the disambiguating row into `ignore-checks`:

```yaml
with:
  ignore-checks: |
    [
      { "app": "github-actions", "workflow": "ci-go.yaml", "name": "check" }
    ]
```

The command covers **check_runs only** — the data source `ignore-checks` filters against. It does not include legacy commit statuses (`/commits/{sha}/status`) or PR reviews (`/pulls/{n}/reviews`). automerge-gate likewise reads only check_runs (plus, in `gate-mode: private`, PR reviews for the approval signal); legacy commit statuses are not evaluated. Signals such as Copilot Code Review surface as PR reviews and never appear in `/check-runs`.

#### Tune polling interval for fast CI

```yaml
- uses: pkgdeps/automerge-gate@v5.2.1
  with:
    gate-mode: 'private'
    poll-interval-seconds: '10'
```

## Re-evaluate on label changes

Some checks depend on the pull request's labels, for example a job that fails until a label is added. Adding the label does not create a new commit, so by default the gate does not start again and the required check keeps the old result.

To re-evaluate, add `labeled` and `unlabeled` to the gate workflow's activity types and list the labels your checks depend on in the job's `if:`. There is no action input for this; the workflow file is the opt-in. In private mode:

```yaml
on:
  pull_request:
    types: [opened, synchronize, reopened, auto_merge_enabled, labeled, unlabeled]
  pull_request_review:
    types: [submitted]

jobs:
  gate:
    if: >-
      (github.event_name != 'pull_request_review' ||
       github.event.review.state == 'approved') &&
      (!github.event.label.name ||
       contains(fromJSON('["breaking-change-approved", "skip-changelog"]'), github.event.label.name))
```

- `github.event.label` exists only on `labeled` / `unlabeled` events, so the other events pass the label condition. List only `labeled` or only `unlabeled` in `types` to react to one of them.
- Other labels skip the job, so they do not start a runner or cancel a gate that is already polling. Without the label condition, every label change starts the gate job, including labels added by bots.
- The check's own workflow must listen to `labeled` / `unlabeled` too. The gate waits for its new run and uses that result (see [Cancelled runs replaced by a newer run](#cancelled-runs-replaced-by-a-newer-run)).
- A label is not merge intent. The gate polls only when Auto Merge is enabled or a write-permission Approve is active, and skips otherwise.
- The list is inline because GitHub does not make [`env` available in a job's `if:`](https://docs.github.com/en/actions/reference/workflows-and-actions/contexts#context-availability). To keep it outside the workflow file, store the JSON array in a repository variable and use `fromJSON(vars.GATE_LABELS)`.

> [!WARNING]
> Do not filter labels with `if:` in public mode. The gate job itself is the required check there, and GitHub reports a skipped job as passing. Public mode already polls on every listed event, so adding the activity types is enough.

## Stacked pull requests

> [!NOTE]
> `poll-on-stacked-pull-requests` is a workaround. It is based on an experiment (2026-11-17, [#46](https://github.com/pkgdeps/automerge-gate/issues/46)), not on documented GitHub behavior: auto-merge on a stack did not deliver `pull_request.auto_merge_enabled`. If GitHub starts delivering that event, private mode works for stacks without this input and the input may be deprecated.

Private mode waits for merge intent before it polls. For a pull request in a [GitHub stack](https://docs.github.com/en/pull-requests/how-tos/merge-and-close-pull-requests/merging-stacked-pull-requests), that signal never arrives: enabling auto-merge on a stack records `auto_merge_enabled` in the pull request timeline, but GitHub does not deliver the `pull_request.auto_merge_enabled` event to webhooks or to GitHub Actions (observed on 2026-11-17, see [#46](https://github.com/pkgdeps/automerge-gate/issues/46)). The required check stays at `Expected` and the stack cannot merge.

Set `poll-on-stacked-pull-requests: 'true'` to make every pull request in a stack poll without waiting for merge intent, and add `stacked` to the workflow's activity types:

```yaml
on:
  pull_request:
    types: [opened, synchronize, reopened, auto_merge_enabled, stacked]
  pull_request_review:
    types: [submitted]

# ...
      - uses: pkgdeps/automerge-gate@v5.2.1
        with:
          gate-mode: 'private'
          poll-on-stacked-pull-requests: 'true'
```

- `stacked` is required. `pull_request.opened` never carries the `stack` object, because a pull request joins a stack after it is created. Without `stacked`, a pull request that is stacked and never pushed again gets no status.
- Every pull request in the stack polls, because GitHub merges a stacked pull request only when all pull requests below it have passing checks.
- Pull requests outside a stack keep the usual private-mode behaviour and skip until merge intent arrives.
- The cost for stacked pull requests is the same as public mode: one polling job per push.
- To re-run the gate on a stacked pull request, push a commit or re-run the job. Toggling auto-merge does not start the workflow.

## Outputs

| name                | description                                    |
| ------------------- | ---------------------------------------------- |
| `state`             | `success` / `failure` / `skipped`              |
| `total-checks`      | Number of check_runs observed before filtering |
| `evaluated-checks`  | Number of check_runs after filters             |
| `completed-checks`  | Number of completed check_runs after filters   |
| `polled-iterations` | Number of polling iterations performed         |

## Cancelled runs replaced by a newer run

When two events arrive for one SHA (a bot pushes the same commit twice, a label is added right after a push, a webhook is re-delivered), GitHub starts each matching workflow twice. With `concurrency: cancel-in-progress: true`, the second run cancels the first, and the first run's jobs stay on the SHA as `cancelled` check_runs next to the new run's results. The Checks API's `filter=latest` only hides re-runs inside one check_suite, and each workflow run has its own check_suite, so both sets of results are returned.

The gate lists the workflow runs for the SHA (`GET /repos/{owner}/{repo}/actions/runs?head_sha=...`) and treats a workflow run as replaced when a newer run with the same workflow file and the same event exists. In a replaced run, the gate ignores a `cancelled` check_run, and ignores any other check_run when the newest run has a job with the same name that finished with a result other than `skipped`. No configuration is needed.

- A job whose result depends on the event payload is judged by the newest run. For example, a job that fails until a PR label is added fails in the first `pull_request` run, and passes in the run started by `labeled`; the gate uses the passing result. Re-running the first run does not help here, because a re-run replays the original payload.
- A job that failed in the older run still fails the gate when the newest run skips that job (for example via `if:`), because `skipped` does not show that the failure is fixed.
- The newest run of each workflow is always evaluated, so a run you cancel by hand, with no newer run, still fails the gate.
- A `push` run and a `pull_request` run of the same workflow are treated as separate and never replace each other.
- A workflow run that has started but has no jobs yet (the newer run is often in this state for a few seconds) counts as pending, so the gate waits for its jobs instead of reporting success early. The same applies to an unfinished run whose listed jobs have all completed, because a later job (`needs:`) may not be listed yet. Runs of the gate's own workflow file are not waited on. To stop waiting on a workflow whose runs can stay queued (for example on a self-hosted runner), exclude it with a `workflow` rule in `ignore-checks`; a `name` rule only matches once the jobs exist.
- This needs `actions: read`. When the token cannot list workflow runs, the gate fails with an error that names the missing permission. When GitHub refuses the request because of a rate limit, the error says so instead.

The cases used to verify this on real GitHub are listed in [docs/e2e-test-cases.md](docs/e2e-test-cases.md).

## Security model

automerge-gate aggregates checks into one result. It trusts everyone who has write access to the repository, and it does not guarantee where the required check comes from.

This is how required status checks work on GitHub, with or without the gate. GitHub's documentation says: "Any person or integration with write permissions to a repository can set the state of any status check in the repository" ([Available rules for rulesets](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-rulesets/available-rules-for-rulesets#require-status-checks-to-pass-before-merging)). Someone who can push can add a workflow on any branch and write `automerge-gate/all-passed: success` on a pull request's head commit with `GITHUB_TOKEN`. Selecting GitHub Actions as the expected source of the required check does not stop this, because every workflow's `GITHUB_TOKEN` acts as the same GitHub Actions app. Making a CI job the required check instead of the gate has the same weakness, and so do the checks the gate aggregates.

The gate runs with write-level access, so it cannot close this gap by itself. The controls that can are the ones only repository or organization administrators can change:

- **Require an approval from someone other than the author.** A forged status then skips CI but not the review.
- **Restrict who can change workflow files.** A push ruleset with [Restrict file paths](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-rulesets/available-rules-for-rulesets#restrict-file-paths) on `.github/workflows/**` rejects pushes that add or change a workflow on any branch. Push rulesets need GitHub Enterprise Cloud and a private or internal repository. A `CODEOWNERS` entry is not a substitute: it applies to pull requests, and the forging workflow never appears in one.
- **Accept the required check only from a dedicated GitHub App.** In `gate-mode: private`, the commit status is written with the `token` input. Pass a GitHub App installation token, and select that App as the expected source of the required check in the ruleset. This helps only when a workflow on an arbitrary branch cannot obtain the App's private key. A repository or organization secret does not meet that condition.

## Limitations

- **Merge queue (`merge_group`)** is not supported.
- **Other events**: the gate only handles `pull_request` and `pull_request_review`. Started by any other event (`push`, `pull_request_target`, `merge_group`, ...), the job fails instead of passing without evaluating anything.
- **Dead runner / job timeout**: the polling job can be killed before it finishes (its `timeout-minutes` fires, the runner dies, and so on). The gate job's check_run then ends as `failure` or `cancelled`. The required check stays red and merge stays blocked. To retry, disable Auto Merge and enable it again.
- **CIs that only write legacy commit statuses**: GitHub has two CI reporting APIs. Modern CIs (GitHub Actions, Cloudflare Pages, Codecov) use the check_run / check_suite API. Some older or self-hosted CIs (Atlantis, some Jenkins setups) only use the legacy commit-status API. This action only reads the check_run / check_suite side, so a CI that only writes legacy commit statuses is not aggregated. If you depend on such a CI, add it as a separate required check in your ruleset alongside `automerge-gate/all-passed`.

## Versioning

Releases are published as **immutable semver tags** (`v1.0.0`, `v1.1.0`, ...). There is intentionally no moving major tag (`v4`) — pin a fixed version in your workflow and let Renovate / Dependabot open PRs when a new version ships. This eliminates the supply-chain risk of a moving tag being silently rewritten.

## License

MIT
