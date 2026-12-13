# Agent Guidance

This repository publishes as `@aresowj/pi-lazy-tools` (a Pi extension package) and maintains external skill references in `EXTERNAL_SKILLS.md`. Rules that apply in every repository live in [`global/`](global/MANIFEST.md). This file holds only what is true inside this repository.

## Starting new work

Pull the main clone before starting new work. Each machine has its own clone at `~/agents` (Windows and WSL are separate homes), so pull the one on each machine:

```bash
git -C ~/agents pull --ff-only origin main
```

## Repository structure

- `global/` — generic agent rules (`AGENTS.md`, `claude.md`) and the manifest of installed views. See [`global/MANIFEST.md`](global/MANIFEST.md).
- `scripts/install-agent-rules.sh` — writes those views into each harness's home directory; `--check` reports drift. `scripts/test-install-agent-rules.sh` tests it in a sandbox home.
- `scripts/check-global-rules.sh` — pre-commit guard that keeps `global/` free of machine names, user names, and absolute paths.
- `scripts/install-worker-link.sh`, `scripts/run-worker.sh` — the headless worker wrapper and its PATH link.
- `agents/` — subagent definitions. Each has `<name>.toml` for Codex and `<name>.md` for Claude Code.
- `skills/` — skills the installer links into each harness (`wave-orchestrator`, `platform-bugbash`, `orchestrator-plan`, `external-worker`).
- `antigravity/` — Antigravity custom subagent definitions (`agents/<name>/agent.md`, linked into `~/.gemini/config/agents/`) and example MCP config. See [`antigravity/README.md`](antigravity/README.md).
- `mcp/external-workers/` — zero-dependency Stdio MCP server exposing `ask_external_model` and `run_opencode_worker`.
- `workflows/` — reusable OpenChamber `openchamber_workflow` scripts (see `workflows/README.md`). Copy one into `<repo>/.openchamber/workflows/` (or via `workflow.save`) and start it from the Workflows panel.
- `claude/` — Claude Code user settings mirrored from `~/.claude/settings.json`, including the default subagent model.
- `extensions/lazy-tools/` — Pi extension (Node.js, TypeScript). Defers heavyweight tool groups behind `search_tools` to keep system prompts small. Its rules module is covered by `npm test`.
- `opencode/` — user-scope OpenCode config: the Repowise MCP entry. See [`opencode/README.md`](opencode/README.md).
- `docs/cursor-worker-daemon.md` — macOS launchd setup for `agent worker`. The `scripts/cursor-worker/` scripts it describes are not tracked in this repository.
- `.pi/` — Pi environment config (packages list, settings, auth). See `README.md` for Pi setup.
- `EXTERNAL_SKILLS.md` — registry of external skills with restore and validation instructions.
- CI runs `pre-commit` hooks on every PR and push to `main`.

## Setup and sync

On each machine, run the installer from the main clone after pulling, and again after any change under `global/`:

```bash
bash ~/agents/scripts/install-agent-rules.sh           # write the views and link the skills
bash ~/agents/scripts/install-agent-rules.sh --check   # exit 1 when a view is stale
bash ~/agents/scripts/install-worker-link.sh           # put run-worker on PATH
```

- The installer writes generated copies and imports, not symlinks into a clone, so a view never points into another machine's home. Do not hand-edit a view; edit `global/` or the local overlay.
- Machine facts (hostnames, local model routing, paths) go in `~/.config/agent-rules/local.md`, which stays out of git. See [`global/MANIFEST.md`](global/MANIFEST.md).
- Run the installer from the main clone. It refuses a linked worktree.
- Shell scripts must keep LF line endings on Windows. `.gitattributes` sets that for every new checkout. A clone made before that change keeps CRLF copies of its `scripts/*.sh` files. If `git status` is clean there, run `git ls-files -- 'scripts/*.sh' | xargs rm -f && git checkout -- scripts/` once; the deleted files are tracked, so the checkout writes them back with LF.

## Keeping agent definitions in sync

Each agent in `agents/` has two definitions: `<name>.toml` for Codex and `<name>.md` for Claude Code. Keep them in sync:

- Any change to one file's `name`, `description`, or instructions (the TOML `developer_instructions` and the Markdown body) must be made to the other in the same commit.
- When adding a new agent, create both files. When removing one, remove both.
- Models are per-harness and intentionally differ: TOML `model`/`model_reasoning_effort` use Codex models; Markdown `model:` uses Claude models. Changing one does not require changing the other.
- Harness-specific wording may differ only where a feature does not exist in the other harness (for example, Codex `sandbox_mode` vs. Claude Code `tools:` and a read-only instruction).

## Repowise (local code index)

Repowise indexes a repository locally and answers from that index instead of
repeated greps: dependency graph, git history signals, code health, dead code
and docs. Harnesses with the MCP server wired call its tools; anywhere else the
same index answers through the CLI (`repowise ask "<question>"`,
`repowise health`, `repowise status`). See
[`opencode/README.md`](opencode/README.md) for the user-scope MCP entry, the
per-repository indexing steps and the upgrade procedure.

Sequence after upgrading Repowise or starting on a new repository:

```bash
uv tool upgrade repowise        # or: pipx upgrade repowise
repowise agents refresh         # carry the new release into every wired agent
repowise next --prompt setup    # finish any remaining setup, handed to your agent
repowise update --working-tree --index-only   # index uncommitted work too
repowise doctor                 # every row must be ✓ OK
```

Upgrading alone changes nothing on disk: `agents refresh` is the step that
rewrites the MCP entries and hook paths of every agent already wired. Restart
OpenCode and Claude Code afterwards, because MCP servers and hooks load only at
startup.

<!-- REPOWISE_DISTILL:START — Do not edit below this line. Auto-generated by Repowise. -->
For any question about this codebase, call a Repowise tool first (get_answer for how/where/why questions, search_codebase for an identifier, get_context for callers or a file).

### Output Distillation

- Prefer `repowise distill <cmd>` for noisy commands: test runs, builds, `git status`/`log`/`diff`, searches, file listings. It runs the command unchanged (exit code preserved) and prints a compact, errors-first rendering; every error line survives.
- Output may contain a marker like `[repowise#a1b2c3d4e5f6: 230 lines omitted (~6.1k tokens); restore: repowise expand a1b2c3d4e5f6]`. The omitted content is fully preserved: run `repowise expand <ref>` to retrieve it, or `repowise expand <ref> -q <regex>` for just the matching lines.
- Never re-run a command to see omitted output; expand the marker instead.
- For structure-level questions about a large indexed file ("what's in here", "which function handles X"), `get_context(["path"], include=["skeleton"])` returns the file with bodies elided (every signature plus the bodies of the most central symbols) at a fraction of the cost of a full Read.
<!-- REPOWISE_DISTILL:END -->

## Pushing changes
Commit directly on `main` in the main clone and push it (`git push origin main`) once the pre-commit checks below pass. Do not create a branch, worktree, or PR unless the user asks for one; then the PR Readiness Policy below applies.

## PR Readiness Policy
When a PR is requested, always open it directly as ready for review (never `--draft`): only after the verify command is green, everything is committed and pushed, and no more commits are expected for the first round before a reviewer comes in. If the PR is not yet at that bar, keep working on the branch and do not open the PR yet. Iterate with AI review on the PR, fixing findings on the same branch, and merge once checks pass, there are no high findings, and the reviewer does not ask for more changes.

## Multi-PR Orchestration Plans
When preparing or exporting a multi-PR plan for `scripts/orchestrate-prs.mjs`, load and follow `skills/orchestrator-plan/SKILL.md` to emit `tasks/<slug>/dag.json` and `tasks/<slug>/plan.md` validated with `--dry-run`.

## Pre-commit verification

Besides the generic checks in `global/AGENTS.md`, before pushing or opening a PR in this repository:

1. Run `pre-commit run --all-files`. It includes the `gitleaks` and `check-global-rules` hooks.
2. Verify `extensions/lazy-tools/index.ts` passes TypeScript when the pi dev environment is available, and run `npm test`.
3. Check that no `.pi/auth.json` is staged.

Never use CI as the first validation pass.
