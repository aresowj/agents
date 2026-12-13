# Global agent rules: manifest

`global/` holds the rules that apply in every repository. Nothing in it may name a machine, a user, or an absolute path. The pre-commit hook `scripts/check-global-rules.sh` enforces that.

| File | Read by |
|---|---|
| [`AGENTS.md`](AGENTS.md) | every harness |
| [`claude.md`](claude.md) | Claude Code only |

## Installed views

The installer writes these views into the home directory of the machine it runs on. Paths are relative to `$HOME`. `--check` compares them with this folder without writing anything.

<!-- views:begin -->
```text
# name             method  target                       sources
claude             import  .claude/CLAUDE.md            global/AGENTS.md global/claude.md
codex              copy    .codex/AGENTS.md             global/AGENTS.md
opencode           copy    .config/opencode/AGENTS.md   global/AGENTS.md
gemini             copy    .gemini/GEMINI.md            global/AGENTS.md
claude-skills      links   .claude/skills               skills
opencode-skills    links   .config/opencode/skills      skills
agents-skills      links   .agents/skills               skills
antigravity-agents links   .gemini/config/agents        antigravity/agents
```
<!-- views:end -->

- `import` writes `@` lines. Claude Code expands them at launch, so a change applies in the next session without re-running the installer.
- `copy` writes a generated copy with a header. Re-run the installer after changing anything here.
- `links` links each folder under the source into the target folder: symlinks on POSIX, directory junctions on Windows (no admin rights needed).

## Local overlay

Machine facts go in `~/.config/agent-rules/local.md` on that machine. The file stays out of git. When it exists, the installer imports it into Claude Code and appends it to the copies. Write your real values in that file, never in this folder. Example of its contents:

```markdown
## Local agent routing

- Helper model on `<host>`: one task at a time, about 65k context, about 40 tokens per second. Use it for simple to medium reasoning and coding work.
```

## Adding a view

Add a row between the markers above, then run `bash scripts/test-install-agent-rules.sh`.
