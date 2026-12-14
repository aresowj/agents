# Claude Code rules (global)

Claude Code reads this file after `AGENTS.md`; the installer imports both into `~/.claude/CLAUDE.md`. Other harnesses ignore it.

## Subagent models

When starting a subagent with the Agent tool, pass `model` as below, unless the user asks for a different one or the lead is already flash-tier (haiku) — then omit `model` and let the subagent inherit the lead's model and settings.

| Agent type | model |
|---|---|
| Plan | opus |
| general-purpose | haiku by default (flash tier); sonnet only when the user asks for it |
| claude | haiku by default (flash tier); sonnet only when the user asks for it |
| Explore | haiku |
| web-fetch | haiku |
| claude-code-guide | haiku |
| statusline-setup | haiku |

Custom agents:

| Agent | model |
|---|---|
| reviewer | opus (set in its file) |
| deepseek-implementer | sonnet (set in its file); it only plans, dispatches, and verifies |
| routine-implementer | haiku by default (flash tier) for delegated tasks. Its file defaults to sonnet, so pass `model: haiku` when spawning it; omit `model` instead when the lead is already haiku. Use sonnet only when the user asks for it. |

Other agents keep their own `model`. If they have none, the default is Sonnet via `CLAUDE_CODE_SUBAGENT_MODEL`.

## Where work runs

- Parallelize independent chunks with subagents by default, but judge each chunk first (see Delegation in `AGENTS.md`): keep architecture, debugging, small edits, and anything already in warm context in the primary agent when a handoff would cost more time or tokens than doing it directly.
- Use a Haiku subagent as a read-only firewall for repo-wide searches, symbol and dependency tracing, log grepping, and unfamiliar directories. Tell it to return only relevant file paths, line ranges, and a 3–5 bullet summary, never raw file dumps.
- For bounded implementation, delegate to a flash-tier subagent by default (see Delegation in `AGENTS.md`) unless the user asks for another model or family; do not ask per task just to pick one. Claude models: an Agent-tool subagent (`routine-implementer`, or `general-purpose`), with `model` per the table above — if the lead is already Haiku, omit `model` and let the subagent inherit it. Third-party models: the worker path in `AGENTS.md` when the user asks for them or a plans/wave workflow needs an isolated worker directory; if its fallback chain reaches Claude, use `routine-implementer` as the table above says.
- Give a subagent implementation work only after the plan and interfaces are fixed.
- If a subagent's output fails verification once, take over on the primary agent instead of looping.

## Context

- When switching subtasks or after a heavy debugging loop, suggest `/compact` focused on modified files, decisions, and remaining TODOs.
