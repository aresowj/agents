# Agent Configuration

Portable Pi configuration, extensions, and reusable subagent prompts for local agent workflows.

## Reusable subagents

The agents/ directory contains custom subagent prompts for reuse across projects.

## Claude Code configuration

`claude/settings.json` mirrors `~/.claude/settings.json`, including `CLAUDE_CODE_SUBAGENT_MODEL=sonnet` as the default for subagents without their own model. Restore it by copying it to `~/.claude/settings.json`.

Per-agent model routing (Plan on Opus; general-purpose and claude on Sonnet; Explore, web-fetch, claude-code-guide and statusline-setup on Haiku) lives in [`global/claude.md`](global/claude.md). The installer imports it into `~/.claude/CLAUDE.md`.

## Agent rules

Generic rules live in [`global/`](global/MANIFEST.md). One installer writes them into each harness's home directory and links the skills in `skills/`:

```bash
bash ~/agents/scripts/install-agent-rules.sh           # write the rules and link the skills
bash ~/agents/scripts/install-agent-rules.sh --check   # exit 1 when anything is stale
```

Run it from the main clone on each machine after pulling, and again after any change under `global/`. Git Bash on Windows, WSL, Linux and macOS all work. Machine facts go in `~/.config/agent-rules/local.md`, which stays out of git. Test the installer in a sandbox home with `bash scripts/test-install-agent-rules.sh`.

## Reusable skills

`skills/` contains harness skills that load on demand.

- `wave-orchestrator` — executes a `plans/*.md` backlog in dependency-ordered
  parallel waves: one worktree per plan, `run-worker` for execution, verification
  before each merge, and a live `plans/STATUS.md` schedule.
- `platform-bugbash` — multi-round bugbash of an app on Android emulators, iOS
  simulators or web browsers: sets up the toolchain and a Podman backend, asks
  which platform to test and whether findings should be fixed, walks every screen
  signed in with seeded content on the most popular devices, and records each
  finding in a markdown report as it goes. It then points to the report, or hands
  it to a fix subagent in a model you pick.

The installer links each skill into `~/.config/opencode/skills`, `~/.claude/skills` and `~/.agents/skills`, so `git pull` updates them. On Windows the links are directory junctions, which need no admin rights.

## Pi configuration

The `.pi/` directory contains settings and a package manifest for restoring a Pi environment. The root `@aresowj/pi-lazy-tools` Pi package provides the `lazy-tools` extension, which keeps heavyweight capability groups hidden until searched and activated. Install it with `pi install npm:@aresowj/pi-lazy-tools` after publishing.

Configure default rules inside Pi with `/lazy-tools`: use `eager <tool-or-prefix>`, `lazy <tool-or-prefix>`, `default <tool-or-prefix>`, `show`, or `reset`. Rules persist in `~/.pi/agent/lazy-tools.json` and apply immediately.

Review `.pi/auth.json` before sharing or restoring configuration. Never commit live credentials.

External skills installed outside this repository are pinned in `EXTERNAL_SKILLS.md`.

## OpenCode and Repowise

`opencode/` holds the user-scope OpenCode MCP entry for [Repowise](https://docs.repowise.dev), so every repository on the machine can query a local index instead of grepping. The Repowise guidance lives in the repository's `AGENTS.md`, and the installer writes the generic rules into each harness. Install, restore and upgrade steps: [`opencode/README.md`](opencode/README.md).

## Cursor worker daemon (macOS)

Run this repo as a background **My Machines** worker for Cursor Cloud Agents (starts at login, restarts on crash):

```bash
./scripts/cursor-worker/install.sh
./scripts/cursor-worker/status.sh
```

Full setup, configuration, and troubleshooting: [`docs/cursor-worker-daemon.md`](docs/cursor-worker-daemon.md).

## Validate changes

Run the repository hooks before submitting changes:

```powershell
pre-commit run --all-files
```

CI runs the repository hooks on pull requests and changes to `main`.
