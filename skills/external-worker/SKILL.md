---
name: external-worker
description: >-
  Delegate a bounded coding task, plan, or review to an external model (via the
  external-workers MCP server or scripts/run-worker.sh) while keeping
  Antigravity as the planner and verifier. Use when dispatching work to external
  providers (OpenAI, OpenRouter, DeepSeek, Ollama) or running headless OpenCode
  workers.
---

# External Worker Delegation

Use this skill when the Antigravity planner wants to delegate a bounded subtask
to an external model or headless OpenCode worker.

## Preferred Path: `external-workers` MCP Server

If the `external-workers` MCP server is configured in `~/.gemini/config/mcp_config.json`:

1. **For a second opinion, review, or direct generation** — call `ask_external_model`:
   - `model`: target model ID (defaults to `opencode/muse-ember-1.1-free`; e.g., `gpt-5`, `deepseek-chat`, `qwen2.5-coder:32b`)
   - `prompt`: focused prompt with relevant file excerpts
   - `system_prompt` / `base_url` / `api_key_env`: optional overrides

2. **For full codebase implementation in a worktree** — call `run_opencode_worker`:
   - `worktree_dir`: path to an isolated git worktree (`git worktree add ...`)
   - `plan_file`: path to the markdown plan file
   - `log_name`: short label without slashes (e.g., `auth-fix`)
   - `model`: optional `provider/model` override (defaults to `opencode/muse-ember-1.1-free` first in `run-worker.sh`'s fallback chain)

3. **Flash tasker fallback** — if the task is small/routine or `run_opencode_worker` exits `75` (models exhausted), the `flash` subagent can execute the bounded task directly and verify it.

## CLI Fallback (No MCP Configured)

If the MCP server is not enabled, run the repo's headless worker script directly:

```bash
bash ~/agents/scripts/run-worker.sh <worktree-dir> <plan-file> <log-name>
```

Inspect only the summary line (`worker=<name> exit=<code> model=<model> log=<path>`),
`git -C <worktree-dir> diff --stat`, and `tail -n 25 <log>` on failure.

## Verification

Always run the plan's test/check commands in the worktree yourself before
reporting success or merging.
