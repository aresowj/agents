# Claude Code rules (global)

Claude Code reads this file after `AGENTS.md`; the installer imports both into `~/.claude/CLAUDE.md`. Other harnesses ignore it.

## Subagent models

When starting a subagent with the Agent tool, always pass `model` as below, unless the user asks for a different one.

| Agent type | model |
|---|---|
| Plan | opus |
| general-purpose | sonnet |
| claude | sonnet |
| Explore | haiku |
| web-fetch | haiku |
| claude-code-guide | haiku |
| statusline-setup | haiku |

Custom agents:

| Agent | model |
|---|---|
| reviewer | opus (set in its file) |
| deepseek-implementer | sonnet (set in its file); it only plans, dispatches, and verifies |
| routine-implementer | haiku for simple, mechanical tasks (renames, small edits in one or two files, boilerplate); sonnet otherwise. Its file defaults to sonnet, so pass `model: haiku` for the simple ones. When unsure, use sonnet. |

Other agents keep their own `model`. If they have none, the default is Sonnet via `CLAUDE_CODE_SUBAGENT_MODEL`.

## Where work runs

- Keep architecture, debugging, and edits to three files or fewer in the primary agent. A warm cache makes that cheaper than a subagent.
- Use a Haiku subagent as a read-only firewall for repo-wide searches, symbol and dependency tracing, log grepping, and unfamiliar directories. Tell it to return only relevant file paths, line ranges, and a 3–5 bullet summary, never raw file dumps.
- For bounded implementation, first ask the user whether to use Claude models or third-party models (see Delegation in `AGENTS.md`), unless they already said. Claude models: an Agent-tool subagent (`routine-implementer`, or `general-purpose`), with `model` per the table above. Third-party models: the worker path in `AGENTS.md`; if its fallback chain reaches Claude, use `routine-implementer` as the table above says.
- Give a subagent implementation work only after the plan and interfaces are fixed.
- If a subagent's output fails verification once, take over on the primary agent instead of looping.

## Context

- When switching subtasks or after a heavy debugging loop, suggest `/compact` focused on modified files, decisions, and remaining TODOs.
