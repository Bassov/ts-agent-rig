# `@albasov/ts-agent-rig`

Agent pipeline, roadmap CLI, and quality-gate harness for TypeScript / pnpm repos.

Host repos configure thresholds and check inventories in `quality/gates.json` and OpenSpec in `openspec/config.yaml`. The rig resolves the host root via `process.cwd()` / `quality/gates.json` walk / `git rev-parse` (override with `TS_RIG_REPO_ROOT`).

Host procedural SoT for the agent loop (stages, A/B/C, commit rules, stamp, thin finish) is `docs/agent-loop.md`. Preflight run-card APPLY/PREP procedures point there instead of inlining finish/stamp recipes.

## Binaries

| Binary | Role |
| --- | --- |
| `agent` | `preflight`, `finish`, `finalize`, `ci-brief`, `ci-wait`, `instructions`, `review-brief`, `stats`, `manual-qa`, … |
| `roadmap` | Roadmap CLI |
| `ts-rig-check` | Parallel deterministic check runner (`pnpm check`) |
| `ts-rig-gate` | Gate subcommands (`pr-policy`, `gate-values`, `mutation-scope`, …) |
| `ts-rig-ci` | CI helpers (`report-comment`, `with-playwright-env`, …) |

`ts-rig-check` / `pnpm check` defaults to the **fast** inventory (A): `checks.core` minus integrity members (`openspec-budget`, `codecov-yml`, `roadmap`), with `afterUnit` minus `stryker-diff`. Pass `--inventory integrity` (or `CHECK_INVENTORY=integrity`) for C1-only gates; `--inventory core` keeps the legacy full core+afterUnit wave. Hosts may set explicit `checks.fast` / `checks.integrity` arrays in `quality/gates.json`.

Lefthook pre-push: `ts-rig-ci hook-pre-push` runs `pnpm check:integrity && pnpm check:fast`, except when `AGENT_THIN_FINISH=1` (set by `agent finish` on `git push`) **and** the stage-11 green-tree stamp is current — then it skips both. Hand-push never sets that env, so it always pays A+C1. Never use `--no-verify`.

Before that push, `agent finish` repeats the e2e specs the branch adds or changes (`git diff --diff-filter=ACMR origin/main...HEAD`, `e2e/**/*.spec.ts`, `e2e.flakySpecs` left out) `E2E_PREPUSH_REPEATS` times (default 16; `0` turns it off) on the built app: `playwright test --project=chromium --workers=1 --repeat-each=N --max-failures=1` with `E2E_LANE=functional`, so frame-budget gates never run there. One failed repeat stops the finish with stage `e2e-repeat`; nothing is pushed and no push attempt is spent. A pass is cached per tree, count and spec list (`.git/agent-finish-e2e-repeat.json`). The default is measured: 16 repeats miss a 1-in-4 flake with 1 % chance at about 5 min for a median spec; the flakes main saw in four weeks (about 1 in 160 runs) are out of reach of any count that costs minutes.

Then `agent finish` runs the tests the branch adds or changes on the **old code**: a temporary worktree (OS temp dir, removed afterwards) at `git merge-base origin/main HEAD`, with the branch's test side laid over it (`*.test.*`, `*.spec.*`, `*.test-helpers.*`, `e2e/**`, `test/**`, `__tests__/**`, `__snapshots__/**`, `fixtures/**`) and every other path left at the merge base. `node_modules` (and `.local_dev/playwright-libs`) are symlinked from the checkout. Unit tests run with `vitest run --reporter=json`; e2e specs (`e2e.flakySpecs` left out) run after a reset to the merge base with only the `e2e/` side laid over (a host build that typechecks every test still builds the old app), `playwright test --project=chromium --workers=1 --retries=0` with `E2E_LANE=functional` on a port of their own. The result is a table in the PR body, `## Tests on the old code` (test | fails on the old code | reason), with the time the step took; it goes in by itself, before `## Metrics`, on a new PR and on an existing one.

- **Fix items** (task `tag: fix`; without a task, a `fix/` branch): a test file that passes on the old code, or that gave no result, stops the finish with stage `old-code`; nothing is pushed. Other items only show the table.
- A test file of a **new module** (the old tree cannot find a module or export it imports) counts as failing, with that reason. A test run that crashed on the old code (its worker died, e.g. out of memory under the old code's cost) counts as failing too. Any other load error proves nothing and is "no result".
- A test that **guards existing behaviour** carries `old-code-guard: <one line of why>` in a comment: it is not run, shows as `no (guard)` with its why, and never stops the finish. A mark without a why stops a fix.
- Not run: a branch with no product change (tests only), no added or changed test, `OLD_CODE_CHECK=0`. A run is cached per merge base, tree and test list (`.git/agent-finish-old-code.json`); a run with a "no result" row is not cached.
- The old tree runs on the dependencies installed in the checkout. `OLD_CODE_DEPS_ROOT=<dir>` links them from another checkout instead (a merged fix of an older lockfile).

`agent old-code [--base R] [--head R] [--kind fix|other]` runs the same check on any two revisions (a merged squash fix: `--base X^ --head X`) and exits 1 when it would stop a finish.

`agent test-audit [--out F]` (also `node src/test-audit.mjs --root DIR --out F`, Node built-ins only, for a scheduled workflow) lists tests that repeat another test word for word (comments and spacing aside) and tests that only check a constant (every statement `expect(CONSTANT).toBe(literal)`). It is a finding for the queue; it never deletes a test.

### `agent ci-wait`

Polls the PR for the current branch (`gh`) until checks settle (default timeout 45m; `--timeout <minutes>`, `--pr N`). Ignores `codecov/patch` and skipped checks. Prints `OK` (exit 0) when the rest pass; otherwise prints failed job names plus a truncated failed-log tail (~80 lines each) and exits non-zero.

### Patch-coverage base

Local `ts-rig-gate patch-coverage` / `check-patch-coverage` always scores against the branch base = merge-base with `origin/main` (same as Codecov). The phase-commit `STRYKER_DIFF_BASE` applies only to `e2e:changed` and `stryker:diff`, not patch coverage.

## Task file

`agent` commands take the task from `.cache/agent/task.md` in the worktree. A
factory launcher writes it; to work without a factory, write it by hand before
`agent preflight`:

```md
---
slug: tray-remove-timer
title: Bug: the tray keeps a timer after unmount
tag: lite
---

## Why

One or two sentences.

## Scope

- [ ] what to change
- **Browser check:** what to look at (or `none`)

## Done when

- a check anybody can repeat
```

- Front matter is `key: value`, one per line, between `---` lines; no quoting
  needed. `slug` is kebab-case, `title` one line, `tag` one of `prep`,
  `feature`, `fix`, `lite`, `process`. Other keys are ignored.
- The branch is `fix/<slug>` for `tag: fix` or a title with the word "bug",
  else `feat/<slug>`. Optional `branch: feat/<name>` or `fix/<name>` overrides
  it. A worktree already on `feat|fix/<slug>` keeps its branch.
- `lite` works without `openspec/changes`; `prep` with a `## Scope` checkbox
  and Done when gets the prep fast-track; the other tags take the full track.
- Done when is required, as a `## Done when` section or a
  `- **Done when:** …` line. `Burn-in: N` on its own line raises the e2e
  burn-in count.
- `finish` publishes the title, Done when and the Browser / Perf lines in the PR
  body. Local absolute paths and well-known token shapes are cut there; that is
  a safety net, so keep private things out of these fields.
- Never commit the file: `.cache/` must be in the host's `.gitignore`.

| Command | Task file | No task file, `docs/roadmap.md` exists | Neither |
| --- | --- | --- | --- |
| `preflight` | task and branch from the file; no `gh pr list`, no `roadmap next` | `roadmap next` | error |
| `instructions`, `review-brief`, `manual-qa` | slug from the file; the brief carries title and Done when, manual QA the Browser / Perf lines | slug from the branch, manual QA reads the item file | error, unless `--change` is given |
| `finalize` | archives the change; no `roadmap done`, stages only `openspec` | also `roadmap done` and `docs/roadmap*` | error |
| `finish` | puts a `## Task` block (name, Done when, `Burn-in:`) at the top of the PR body, also on an existing PR | body as given | error |

A task file for another branch is an error, not a guess. The file wins when the
roadmap is still in the repo. The ratchet keeps comparing roadmap item texts
between base and head in hosts that have them; without item files nothing in
the repo guards Done when, so the task's owner (factory, reviewer) must.
A host that deletes `docs/roadmap*` also drops the `roadmap` row from
`checks` in `quality/gates.json`.

## `agent finalize`

Stages: dirty-tree check → delta-spec sync check → the item's own tick
evidence → archive → `roadmap done` (not with a task file) → commit → `check:integrity` →
`quality:self-check` → green-tree stamp.

- **Resumable:** passed check stages are cached in the git dir
  (`agent-finalize-stages.json`), keyed by HEAD, `origin/main`, the ratchet
  base / branch and the local Stryker report. A rerun on the same HEAD runs
  only the failed and unrun stages. Any new commit reruns all of them.
- **One actionable line:** a failure prints
  `FAIL <stage>: <first cause> (+N more) — fix, commit, then rerun: …`, then
  the failing rows only and `stages:` with per-stage time / `cached` / `timeout`.
- **Bounded:** each check stage is capped at 10 min
  (`AGENT_FINALIZE_STAGE_TIMEOUT_MS`). A hung stage fails as `timeout`.
- **Delta-spec sync:** the archive refuses an ADDED / MODIFIED requirement that
  is missing from `openspec/specs/<cap>/spec.md`, or that has another text there
  while the branch never touched that file.
- **Re-tagged to lite:** the empty untracked change stub `preflight` wrote for
  the old tag is removed, not reported as a dirty tree.
- **Scoped self-check:** `evidence` reads the item's change plus the change
  dirs the branch diff touches, never leftovers on main. `disables` counts
  NoCoverage mutants in changed files only, as `file:line mutator`.
- Check stages get `GATE_RATCHET_BASE` = `merge-base HEAD origin/main` and
  `PR_POLICY_BRANCH` = the current branch, the same as the pre-push hook.
  Explicit env values win.

## Gate-ratchet waivers (`ts-rig-gate pr-policy`)

- **Owner approval:** a PR-body line `Owner-approved scope change: <reason>`
  waives `gates-json-weaker`, `stryker-weaker`, `item-criteria-loosened`,
  `include-removed`, `exclude-added`, `gate-file-gone`,
  `temporary-excludes-grew` and `test-file-deleted`. Nothing else is waived:
  added skips, retries or suppressions still fail. A PR that deletes specs must
  also list what replaces each of them; the reviewer checks that list, not the
  ratchet.
- **A renamed or moved test counts as deleted** and needs the Owner line: the
  ratchet cannot tell whether the runner's config still picks the new path up
  (`src/a.test.mjs` next to a `*.test.ts` include never runs).
- **Flaky journal:** a PR may add specs to `quality/gates.json`
  `e2e.flakySpecs` when the body has one line per added spec,
  `Flaky-journal: <spec> https://github.com/<owner>/<repo>/actions/runs/<id>`,
  and the PR changes nothing else (`e2e/flaky.json`, the exact copy of the list
  that `gate-values` asks for, and `.md` files under `docs/` and `openspec/`
  aside). A local run reads the line from the commit message, CI from the PR body. The run must be the repo's own `main` run (push, schedule or
  dispatch) of the last 7 days, and the log of one of its failed jobs, in any
  attempt, must list that spec as failed outside a `frame-budget gates`
  describe, and the same commit must also have gone green (a re-run of that
  run, or another run of the same workflow on that sha): one red run is a
  failure, not a proven flake. CI refuses a run or log it cannot
  read; a local run without `gh` accepts the URL form and leaves the proof to CI.
- **Caller permissions:** a workflow that calls the reusable `pr-policy.yml`
  must grant `actions: read` next to `contents: read` (since v0.2.26); without
  it GitHub does not start the workflow and the required check never reports.

## Programmatic

```js
import { loadGates } from '@albasov/ts-agent-rig/load-gates'
```

## Develop

```bash
pnpm test
pnpm test:pack-smoke
```

No Stryker on this package — Vitest + V8 coverage + pack-smoke only.

## GitHub Actions (host CI)

Pin by **git tag** (Actions are not in the npm tarball). Reusable workflows must
reference composites with a full `Bassov/ts-agent-rig/...@vX` ref — `./` resolves
against the *caller* repo, not this one.

```yaml
- uses: Bassov/ts-agent-rig/.github/actions/setup-node-pnpm@v0.2.1

- uses: Bassov/ts-agent-rig/.github/actions/report-section-pack@v0.2.1
  if: always()
  with:
    section: coverage
    step-outcome: ${{ steps.unit.outcome }}
    missing-report: job-failed
    report: coverage/coverage-summary.json
    body-file: /tmp/coverage-pr-comment.md
    artifact-name: ci-section-coverage
    # Optional, for missing-report: skipped — the text of a skipped section
    # (default "No changed files to mutate."), e.g. a step output with the
    # host's scope line.
    # reason: ${{ steps.scope.outputs.line }}

jobs:
  ci-comment:
    needs: checks
    if: always() && github.event_name == 'pull_request' && needs.checks.result != 'cancelled'
    uses: Bassov/ts-agent-rig/.github/workflows/ci-report-comment.yml@v0.2.1
    with:
      section: coverage
      artifact-name: ci-section-coverage
    secrets: inherit

  # Caller keeps pull_request_target trigger + concurrency:
  pr-policy:
    uses: Bassov/ts-agent-rig/.github/workflows/pr-policy.yml@v0.2.1
    secrets: inherit
```

| Path | Role |
| --- | --- |
| `.github/actions/setup-node-pnpm` | pnpm + Node + optional frozen install (no checkout) |
| `.github/actions/report-section-pack` | `ts-rig-ci report-comment pack` + upload artifact |
| `.github/workflows/ci-report-comment.yml` | Download artifact + `report-comment apply` |
| `.github/workflows/pr-policy.yml` | Base-only gate ratchet (`ts-rig-gate pr-policy`) |

## CI / tests

- `pnpm test` / `pnpm test:coverage` — fast unit + integration (`test/`).
- `pnpm test:pack-smoke` — pack + install into a temp host fixture.
- `pnpm test:host` — full lifted suite under `src/**/*.test.mjs` (expects a Photobooks-shaped host with `quality/gates.json`, roadmap, Stryker configs). Not run in this repo's GitHub Actions.
