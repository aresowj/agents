# Antigravity External Worker Setup

This folder configures Antigravity to plan and verify locally while delegating
bounded subtasks to external models via the `external-workers` MCP server
([`mcp/external-workers/server.mjs`](../mcp/external-workers/server.mjs)) or
[`scripts/run-worker.sh`](../scripts/run-worker.sh).

## 1. Install agent & skill links

Run the repo installer from the main clone:

```bash
bash ~/agents/scripts/install-agent-rules.sh
```

This links:
- `~/.gemini/config/agents/external-worker/agent.md` (custom Antigravity subagent)
- `~/.agents/skills/external-worker/SKILL.md` (skill instructions)

## 2. Enable the `external-workers` MCP server

Merge [`mcp_config.example.json`](mcp_config.example.json) into
`~/.gemini/config/mcp_config.json`, replacing `/ABS/PATH/TO/agents` with your
clone path (e.g., `~/agents` expanded) and setting your API key/base URL if
using `ask_external_model` with a remote OpenAI-compatible endpoint.
