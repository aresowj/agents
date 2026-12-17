# Agent rules (global)

Rules that hold in every repository and every harness. The installer in the agents repository writes this file into each harness's home directory, so edit it here and re-run the installer. Repository rules live in that repository's `AGENTS.md`. Machine facts stay out of git (see `MANIFEST.md`).

## Secrets

- Never commit or paste API keys (the OpenAI key included), tokens, passwords, or auth files into a repository or a chat. Keep them in environment variables or in the tool's own auth store.
- Before pushing, inspect the diff for secrets, auth files, and stale references.

## Starting new work

- Pull the latest default branch, fast-forward only, before starting new work.

## Delegation

- Parallelize by default: split work into independent, bounded chunks and delegate them to subagents concurrently, while the lead does dependent or coordination work itself. Run chunks sequentially only when there is a real dependency between them.
- Judge efficiency for each chunk before delegating: delegate only when the expected saving in wall-clock time outweighs the handoff cost — brief-writing, context transfer, subagent startup, duplicate reading, and verification or rework. If delegation would likely cost more time or tokens (money) than doing it directly — small or trivial tasks, edits to three files or fewer, files already in the lead's warm context, or tightly sequential work — do the work yourself.
- Default delegated work to a flash-tier tasker: the harness's cheapest, fastest capable subagent model (the flash/haiku/mini class; for headless workers, the flash-first `run-worker` chain below). Use another model or family only when the user asks for one; do not ask on every delegation just to pick a family, and do not silently pick a stronger tier. If the lead model is already flash-tier, let subagents inherit the lead's model and settings instead of specifying a different one.
- Keep architecture, root-cause debugging, and the final call in the lead agent; direct work in a warm context is cheaper than a handoff there.
- Hand bounded, fully specified implementation to a worker. The handoff names exact file paths, function signatures, constraints, acceptance criteria, and the verification command.
- Never delegate an ambiguous spec or open-ended debugging.
- Parallel means independent chunks at once. Run implementation and its review one after another: review a chunk only after its implementation returns, never in parallel with the work being reviewed.
- Before handing off or merging code, run a read-only review (a read-only review subagent, where available) with the exact diff, the requirements, and the verification evidence. Keep fixes and the final call in the primary agent.
- If a worker's output fails verification once, take over and fix it directly instead of looping.
- Skip delegation when the user asks for a different workflow.

## Headless OpenCode workers

These rules apply to any harness that drives `opencode run`: Claude Code, Gemini CLI, or a shell script.

- Never run `opencode run` with unredirected stdout or stderr. Streaming output and TTY reads can flood the caller's context or block it.
- Start workers with `run-worker <worktree-dir> <plan-file> <log-name>`. It detaches stdin, writes output to `${OPENCODE_WORKER_LOG_DIR:-/tmp}/opencode-<log-name>.log`, and prints one summary line.
- One worker per git worktree. Never point two workers at the same worktree or at overlapping files.
- When workers finish, read only the exit code, `git -C <worktree-dir> diff --stat`, and `tail -n 25` of the log. Never `cat` a full log.
- Do not pass `--dir` to `opencode run`. The wrapper changes into the worktree itself.
- Keep the DeepSeek key in `DEEPSEEK_API_KEY` or `opencode auth login`, never in a repository.
- Model chain, in order. Move to the next tier only when the current one fails to run (rate limit, exhausted quota, auth error, unavailable model):
  1. `opencode/muse-ember-1.1-free`
  2. `opencode-go/deepseek-v4.1-flash`
  3. `deepseek/deepseek-flash`
  4. A Claude subagent: `general-purpose` on haiku (see `claude.md`).
- `run-worker` moves to the next tier only if the attempt left `HEAD` and `git status --porcelain` unchanged. An attempt that changed the worktree is final. Exit code 75 means every OpenCode tier made no progress; only then use tier 4. Never fall back for ordinary failures such as failing tests or an out-of-scope diff; fix those on the same chain.
- Overrides: `OPENCODE_WORKER_MODELS` sets the chain, `OPENCODE_WORKER_MODEL` pins one model, and `OPENCODE_WORKER_LOG_DIR` sets the log folder.

## Verification

- Run the repository's pre-commit hooks, or its test command, before pushing or opening a PR. Never use CI as the first validation pass.
- Run targeted tests first (one file or test name) with quiet flags. Pipe verbose output to `tail -n 60` or `grep -E "FAIL|ERROR"`, and read only the first failing stack trace.

## Context hygiene

Keep tool output small. Never dump raw logs, lockfiles, or unscoped diffs into context.

- Check `git status -s` and `git diff --stat` first. Scope diffs to paths and exclude lockfiles and generated files. Limit history with `git log -n 10 --oneline`.
- Search with `rg -l` or `rg -n -C 2` before opening files. Read line ranges, not whole files over about 250 lines. Never read build output, minified bundles, or raw JSON or CSV dumps.
- Cap noisy commands with `head` or `tail`. If you must query a large output repeatedly, write it to a file and search that file.
- When switching subtasks or after a long debugging loop, summarize the modified files, decisions, and open TODOs before continuing.

## Repository navigation maps

- If a repository ships a generated navigation map or index (for example `REPO_MAP.md` or `docs/decisions-index.md`), use it selectively for orientation and overview questions: routes to features, routes to handlers, shared modules, and area/file-count summary tables.
- Read only the relevant section of a map; search large index files with `rg` instead of reading them end to end.
- Skip the map for targeted file, symbol, or line lookups; a direct search and read is usually cheaper than loading the whole map.

## Pull requests and review follow-up

- When opening a PR, include the full provider/model name of the agent that opened it (for example `provider/model`), plus its reasoning effort when the harness exposes one.
- Always open PRs directly as ready for review (never `--draft`), once local verification is green, everything is committed and pushed, and no more commits are expected for the first review round.
- Iterate with AI review on the PR: fix findings on the same branch and push to re-run review.
- Merge the PR once CI is green, there are no high findings, and the reviewer does not ask for more changes.
- Run test, lint, build, and log commands through `repowise distill <cmd>`, or through the repository's compact test runner, instead of dumping raw output.
- Report only failing test names, exact `file:line` locations, and distilled error summaries. Never paste stack traces or passing-test logs.
- If a session already holds heavy implementation context and needs several review-fix cycles, start a fresh session instead of stacking fix loops onto the tail.

## Skills

- To execute a `plans/*.md` backlog, use the `wave-orchestrator` skill.
- For a bugbash or QA pass on Android, iOS, or web, use the `platform-bugbash` skill. It records findings in a report as it goes and fixes nothing during the run.
