# OpenChamber workflows

Reusable `openchamber_workflow` scripts. Each file starts with
`export const meta = {...}` and is checked with `workflow.check`,
saved with `workflow.save`, and started with `workflow.run`.

## orchestrate-plan.js

Orchestrates any file-scoped fix plan (`dag.json` + `plan.md` under a
plan directory, e.g. `tasks/my-plan`):

- validates the DAG (no cycles, no duplicate branches, non-empty scopes),
- fans ready PRs out in parallel (default `concurrency = 2`) with one
  isolated worktree per PR,
- runs minimal-context implementation workers that open ready-for-review PRs via `gh` (never drafts — only once verify is green, everything is committed and pushed, and no more first-round commits are expected),
- polls `on-demand-pr-review.yml` per PR (handling the 15-minute
  `synchronize` debounce) with fresh fix-round agents on
  `CHANGES_REQUESTED` (default `maxFixRounds = 3`),
- reports a status table and persists it under
  `~/.local/state/pr-orchestrator/<repo>/<slug>/REPORT.md`.

Run args: `planDir` (required), `dagFile`/`planFile` names, optional
`specJson` (creates the dag/plan files when missing), `baseBranch`,
`concurrency`, `maxFixRounds`, `only`, `cheapModel`/`strongModel`.

## Install into a repository

Copy the file to `<repo>/.openchamber/workflows/` (or paste its content
through `workflow.save`), then start it from the Workflows panel with
`planDir` set.
