#!/bin/sh
# Background push started by .githooks/post-commit. Reads MERIDIAN_PUSH_* from
# the environment so a worktree path never has to be quoted into this file.
cd "${MERIDIAN_PUSH_ROOT:?}" || exit 0
log=${MERIDIAN_PUSH_LOG:?}
fail=${MERIDIAN_PUSH_FAIL:?}
branch=${MERIDIAN_PUSH_BRANCH:?}
lease=${MERIDIAN_PUSH_LEASE-}
# Tells pre-push this is the per-commit background push: quick gate only. The full
# gate is run by hand (pnpm gate) before a pull request is merged.
export MERIDIAN_AUTOPUSH=1
{
  echo "---- $(date -u +%Y-%m-%dT%H:%M:%SZ) $branch ----"
  if [ -n "$lease" ]; then
    git push "$lease" -u origin "$branch"
  else
    git push -u origin "$branch"
  fi
  status=$?
  if [ "$status" -ne 0 ]; then
    printf '%s\n' "auto-push rejected for $branch (exit $status); see $log" > "$fail"
  fi
} >> "$log" 2>&1
exit 0
