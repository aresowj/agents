#!/usr/bin/env bash
# Pre-commit guard for global/: fails when a file names a machine, a user, or an
# absolute path. Those belong in the local overlay or in a repository's AGENTS.md.
#
# Usage: bash scripts/check-global-rules.sh <file>...

set -euo pipefail

# Matching ignores letter case, so 'Kagami' and '/c/users/...' are caught too.
PATTERN='kagami|areso|aresowj|wsl\.localhost|wsl\$|/home/|/Users/|/mnt/[a-z](/|$|[^a-z])|/root/|\\Users\\|[A-Za-z]:\\|[A-Za-z]:/([^/]|$)|~/agents|worktrees|\.pi/auth'

status=0
for file in "$@"; do
  if grep -niE "$PATTERN" "$file"; then
    status=1
  fi
done
if [ "$status" -ne 0 ]; then
  printf 'check-global-rules: move the lines above to the local overlay or to the repository AGENTS.md\n' >&2
fi
exit "$status"
