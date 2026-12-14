#!/usr/bin/env bash
# Sandbox tests for scripts/install-agent-rules.sh and scripts/check-global-rules.sh.
# The installer runs from a copy of global/ and skills/ against temporary homes, so no
# real home directory is touched.
#
# Usage: bash scripts/test-install-agent-rules.sh

set -euo pipefail

REPO=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)
SB=$(mktemp -d)
trap 'rm -rf "$SB"' EXIT

fail() { printf 'FAIL: %s\n' "$1" >&2; exit 1; }
pass() { printf 'ok: %s\n' "$1"; }

is_windows() {
  case "$(uname -s)" in
    MINGW*|MSYS*|CYGWIN*) return 0 ;;
    *) return 1 ;;
  esac
}

# A copy without .git, so the installer treats it as a main clone.
COPY="$SB/clone"
mkdir -p "$COPY/scripts" "$COPY/global" "$COPY/skills"
cp "$REPO/scripts/install-agent-rules.sh" "$COPY/scripts/"
cp "$REPO/global/"*.md "$COPY/global/"
cp -R "$REPO/skills/." "$COPY/skills/"

HOME_DIR="$SB/home"
mkdir -p "$HOME_DIR"
run() { HOME="$HOME_DIR" bash "$COPY/scripts/install-agent-rules.sh" "$@"; }

# 1. A fresh home: --check fails, install writes every view, --check passes.
run --check >/dev/null 2>&1 && fail "--check passed on an empty home"
run >/dev/null || fail "install failed on an empty home"
run --check >/dev/null || fail "--check fails right after install"
pass "install writes every view and --check agrees"

# 2. Claude gets imports; the other harnesses get copies that match global/AGENTS.md.
grep -q "^@.*global/AGENTS.md$" "$HOME_DIR/.claude/CLAUDE.md" || fail "Claude file lacks the AGENTS.md import"
grep -q "^@.*global/claude.md$" "$HOME_DIR/.claude/CLAUDE.md" || fail "Claude file lacks the claude.md import"
for f in .config/opencode/AGENTS.md .gemini/GEMINI.md; do
  tail -n +2 "$HOME_DIR/$f" | cmp -s - "$COPY/global/AGENTS.md" || fail "$f does not match global/AGENTS.md"
done
pass "Claude imports and generated copies match global/"

# 3. Skills link into all four harness folders.
for folder in .claude/skills .config/opencode/skills .agents/skills .copilot/skills; do
  link="$HOME_DIR/$folder/wave-orchestrator"
  [ -d "$link" ] && [ "$(cd "$link" && pwd -P)" = "$(cd "$COPY/skills/wave-orchestrator" && pwd -P)" ] \
    || fail "$folder/wave-orchestrator does not link to the repo skill"
done
pass "skills link into all four harness folders"

# 4. The local overlay is imported into Claude and appended to the copies.
mkdir -p "$HOME_DIR/.config/agent-rules"
printf '## Local test marker\n' >"$HOME_DIR/.config/agent-rules/local.md"
run --check >/dev/null 2>&1 && fail "--check passed after the overlay appeared"
run >/dev/null || fail "install failed with an overlay"
grep -q "local.md$" "$HOME_DIR/.claude/CLAUDE.md" || fail "overlay not imported into Claude"
tail -n 1 "$HOME_DIR/.config/opencode/AGENTS.md" | grep -q "Local test marker" || fail "overlay not appended to the OpenCode copy"
run --check >/dev/null || fail "--check fails after installing the overlay"
pass "local overlay is imported and appended"

# 5. A changed global file is reported as drift, and install fixes it.
printf '\nDrift marker.\n' >>"$COPY/global/AGENTS.md"
run --check >/dev/null 2>&1 && fail "--check missed a changed global file"
run >/dev/null || fail "install failed after a global change"
run --check >/dev/null || fail "--check fails after reinstalling"
pass "--check reports drift and install fixes it"

# 6. A legacy symlink is replaced; its target is left alone.
printf 'victim\n' >"$SB/victim.txt"
rm -f "$HOME_DIR/.gemini/GEMINI.md"
if MSYS=winsymlinks:nativestrict ln -s "$SB/victim.txt" "$HOME_DIR/.gemini/GEMINI.md" 2>/dev/null; then
  run >/dev/null || fail "install failed over a legacy symlink"
  [ ! -L "$HOME_DIR/.gemini/GEMINI.md" ] || fail "legacy symlink was not replaced"
  [ "$(cat "$SB/victim.txt")" = "victim" ] || fail "symlink target was modified"
  pass "legacy symlink is replaced without touching its target"
else
  pass "skipped: this system cannot create file symlinks"
fi

# 7. A file the script did not generate is refused; --force replaces it.
printf 'my own rules\n' >"$HOME_DIR/.config/opencode/AGENTS.md"
run >/dev/null 2>&1 && fail "install overwrote a file it did not generate"
[ "$(cat "$HOME_DIR/.config/opencode/AGENTS.md")" = "my own rules" ] || fail "foreign file was modified"
run --force >/dev/null || fail "--force did not replace the foreign file"
run --check >/dev/null || fail "--check fails after --force"
pass "foreign files are refused, and --force replaces them"

# 8. A skill link that points elsewhere is replaced, and its old target survives.
HOME2="$SB/home2"
mkdir -p "$HOME2/.agents/skills" "$SB/other"
printf 'keep\n' >"$SB/other/keep.txt"
if is_windows; then
  MSYS2_ARG_CONV_EXCL='*' cmd /c mklink /J "$(cygpath -w "$HOME2/.agents/skills/platform-bugbash")" "$(cygpath -w "$SB/other")" </dev/null >/dev/null
else
  ln -s "$SB/other" "$HOME2/.agents/skills/platform-bugbash"
fi
HOME="$HOME2" bash "$COPY/scripts/install-agent-rules.sh" >/dev/null || fail "install failed over a stale skill link"
link="$HOME2/.agents/skills/platform-bugbash"
[ "$(cd "$link" && pwd -P)" = "$(cd "$COPY/skills/platform-bugbash" && pwd -P)" ] || fail "stale skill link was not repointed"
[ -f "$SB/other/keep.txt" ] || fail "replacing the link deleted its old target"
pass "stale skill link is repointed; its old target survives"

# 9. The installer refuses to run from a linked worktree.
WT="$SB/worktree"
mkdir -p "$WT/scripts" "$WT/global"
cp "$COPY/scripts/install-agent-rules.sh" "$WT/scripts/"
cp "$COPY/global/MANIFEST.md" "$WT/global/"
printf 'gitdir: /elsewhere/.git/worktrees/x\n' >"$WT/.git"
HOME="$HOME_DIR" bash "$WT/scripts/install-agent-rules.sh" >/dev/null 2>&1 && fail "installer ran from a linked worktree"
pass "linked worktrees are refused"

# 10. A dangling skill link (its target was deleted) is repointed.
HOME3="$SB/home3"
mkdir -p "$HOME3/.agents/skills" "$SB/gone"
if is_windows; then
  MSYS2_ARG_CONV_EXCL='*' cmd /c mklink /J "$(cygpath -w "$HOME3/.agents/skills/wave-orchestrator")" "$(cygpath -w "$SB/gone")" </dev/null >/dev/null
else
  ln -s "$SB/gone" "$HOME3/.agents/skills/wave-orchestrator"
fi
rmdir "$SB/gone"
HOME="$HOME3" bash "$COPY/scripts/install-agent-rules.sh" >/dev/null || fail "install failed over a dangling skill link"
[ "$(cd "$HOME3/.agents/skills/wave-orchestrator" && pwd -P)" = "$(cd "$COPY/skills/wave-orchestrator" && pwd -P)" ] || fail "dangling skill link was not repointed"
pass "dangling skill link is repointed"

# 11. A directory where a generated file belongs is refused, and nothing is removed.
HOME4="$SB/home4"
mkdir -p "$HOME4/.config/opencode/AGENTS.md"
HOME="$HOME4" bash "$COPY/scripts/install-agent-rules.sh" >/dev/null 2>&1 && fail "install replaced a directory"
[ -d "$HOME4/.config/opencode/AGENTS.md" ] || fail "directory was removed"
HOME="$HOME4" bash "$COPY/scripts/install-agent-rules.sh" --check >/dev/null 2>&1 && fail "--check passed with a directory in the way"
pass "a directory in place of a generated file is refused"

# 12. The global guard catches machine names, user names and absolute paths in any letter
#     case, and passes ordinary prose and URLs.
GUARD="$REPO/scripts/check-global-rules.sh"
PROBE="$SB/probe.md"
for bad in 'Local model on Kagami' 'Areso notes' 'KAGAMI host' 'see /c/users/bob' 'mount /mnt/c here' 'drive D:/ root' 'path C:\Users\x' '\\wsl$\Ubuntu' '/home/x/y'; do
  printf '%s\n' "$bad" >"$PROBE"
  bash "$GUARD" "$PROBE" >/dev/null 2>&1 && fail "guard missed: $bad"
done
printf '%s\n' 'Read https://example.com/docs and keep it short.' >"$PROBE"
bash "$GUARD" "$PROBE" >/dev/null 2>&1 || fail "guard flagged ordinary prose"
pass "the global guard catches names and paths in any letter case, and passes prose and URLs"

# 13. Removed skills leave dangling links that --check flags and install prunes,
#     while real external skill folders and valid external symlinks are preserved.
mkdir -p "$HOME_DIR/.agents/skills/external-kept" "$SB/ext-target"
if is_windows; then
  MSYS2_ARG_CONV_EXCL='*' cmd /c mklink /J "$(cygpath -w "$HOME_DIR/.agents/skills/external-link")" "$(cygpath -w "$SB/ext-target")" </dev/null >/dev/null
  MSYS2_ARG_CONV_EXCL='*' cmd /c mklink /J "$(cygpath -w "$HOME_DIR/.agents/skills/removed-skill")" "$(cygpath -w "$COPY/skills/wave-orchestrator")" </dev/null >/dev/null
else
  ln -s "$SB/ext-target" "$HOME_DIR/.agents/skills/external-link"
  ln -s "$COPY/skills/removed-skill" "$HOME_DIR/.agents/skills/removed-skill"
fi
run --check >/dev/null 2>&1 && fail "--check missed a stale removed-skill link"
run >/dev/null || fail "install failed while pruning stale skill link"
[ ! -L "$HOME_DIR/.agents/skills/removed-skill" ] || fail "stale removed-skill link was not pruned"
[ -d "$HOME_DIR/.agents/skills/external-kept" ] || fail "real external skill folder was removed"
[ -L "$HOME_DIR/.agents/skills/external-link" ] || fail "valid external symlink was removed"
run --check >/dev/null || fail "--check fails after pruning stale link"
pass "stale removed skill links are pruned while external skills survive"

echo "all install-agent-rules and guard tests passed"
