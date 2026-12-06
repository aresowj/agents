---
name: orchestrator-plan
description: Prepare or export a multi-PR execution plan (`dag.json` and `plan.md` in `~/.local/state/pr-orchestrator/<repo>/<slug>/`) compatible with `scripts/orchestrate-prs.mjs`. Use during `/plan` sessions to shape disjoint PRs, or right after plan approval to emit and dry-run-validate the orchestrator files without implementing application code.
---

# Orchestrator Plan Skill (`scripts/orchestrate-prs.mjs`)

Prepare multi-PR plans so `scripts/orchestrate-prs.mjs` can execute each PR in an isolated git worktree with fresh `opencode run` workers, zero merge conflicts, and zero manual fixes.

## Mode Behavior
- **In read-only `/plan` mode**: Design the PR breakdown to obey every contract below so no re-slicing is needed after approval.
- **In write/build mode (export)**: Write ONLY `dag.json` and `plan.md` into `~/.local/state/pr-orchestrator/<repo>/<slug>/` (`<repo>` = canonical repo name, see below; pass `--state-root` to relocate, or explicit `--plan`/`--dag` to override), validate with `--dry-run`, print the `tmux` launch command, and **stop**—do NOT edit application code.

## Required Outputs
1. `~/.local/state/pr-orchestrator/<repo>/<slug>/dag.json`
2. `~/.local/state/pr-orchestrator/<repo>/<slug>/plan.md`

`<repo>` is the canonical repo name derived from the parent directory of
`git rev-parse --path-format=absolute --git-common-dir`, so linked worktrees
resolve to the main repo's folder (e.g. run `git -C <repo> rev-parse
--path-format=absolute --git-common-dir`, take `dirname`, then `basename`).
`scripts/orchestrate-prs.mjs` computes the same folder as `<stateDir>` and
defaults `--plan` to `<stateDir>/plan.md` and `--dag` to `<stateDir>/dag.json`.

## 1. `dag.json` Contract
- Non-empty JSON array of objects:
  ```json
  [
    { "id": "PR-1", "branch": "feat/<slug>-<part>", "dependsOn": [] }
  ]
  ```
- Optional per-node fields: `"base"`, `"model"`, `"effort"`.
- Validation rules:
  - `id` matches `^[a-zA-Z0-9][a-zA-Z0-9._-]*$` and is unique.
  - `branch` is unique, has no spaces or `..`, and does not start with `-` or `/`.
  - `dependsOn` references valid `id`s and is acyclic.

## 2. Parallelism & PR-Sizing Rules
- **Disjoint file ownership**: Partition PRs so parallel workers (`--concurrency 2`) never edit the same files or directories. State each PR's owned scope explicitly.
- **Minimize blocking dependencies**:
  - Prefer `dependsOn: []` (parallel) or **at most 1 dependency** (auto-stacked branch).
  - Avoid 2+ dependencies on one PR unless a manual merge-to-`main` barrier is intentionally desired (`orchestrate-prs.mjs` blocks multi-dependency PRs until all parents merge into `origin/main`).
- **Right-size each PR**: Target ~3–8 files per PR so a fresh worker finishes cleanly in one session.

## 3. `plan.md` Structure (Parser-Critical)
`scripts/orchestrate-prs.mjs` extracts sections by `## <pr-id>` headings:
- **Shared Overview** (everything before the first `## <pr-id>`): Injected into *every* PR worker. Keep under ~40 lines—goal, shared architecture/security/style invariants, and repo-wide constraints.
- **Per-PR Sections**: Create exactly one `## <pr-id>: <Short Title>` heading per entry in `dag.json` (must begin with the exact `id` followed by `:`).
- **No `##` subheadings inside a PR section**: Any `##` heading ends the current PR section. Always use `###` for subheadings inside a PR.
- Each `## <pr-id>` section must specify:
  - **Owned scope**: exact files/directories this PR may touch (and what sibling PRs own).
  - **Concrete changes**: grounded in verified repo file paths, symbols, and invariants—never guesswork.
  - **Handoff contract**: what to write in `<15` lines to `notes/<pr-id>.md` if downstream PRs depend on it.
  - **Verification**: exact targeted test, lint, and typecheck commands the worker must pass before opening the PR.

## 4. Dry-Run Validation & Launch Command
After writing both files into `~/.local/state/pr-orchestrator/<repo>/<slug>/`, run
(`--plan`/`--dag` default to that folder, so they are omitted):
```bash
node scripts/orchestrate-prs.mjs \
  --slug <slug> \
  --model <provider/model> \
  --max-steps 0 \
  --dry-run
```
Fix any DAG or section-extraction errors until `--dry-run` exits `0`, then output the ready-to-run `tmux` command:
```bash
tmux new -d -s <slug> '
  node scripts/orchestrate-prs.mjs \
    --slug <slug> \
    --model <provider/model> \
    --max-steps 0 \
    --concurrency 2 \
    --until ready_to_merge \
    2>&1 | tee -a ~/.local/state/pr-orchestrator/<repo>/<slug>/orchestrator.log
'
```
