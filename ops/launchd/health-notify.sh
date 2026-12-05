#!/bin/sh
# Runs `agent health` once (launchd calls it every 10 minutes, build plan Section 4.5) and raises a
# macOS notification when any check alerts. The full result is in the health log either way.
# Usage: health-notify.sh REPO_DIR
set -u
repo="$1"
cd "$repo/apps/agent" || exit 1
out=$(./node_modules/.bin/tsx src/cli.ts health 2>&1)
code=$?
printf '%s\n' "$out"
if [ "$code" -ne 0 ]; then
  names=$(printf '%s\n' "$out" | sed -n 's/.*"msg":"ALERT: \([a-z-]*\)".*/\1/p' | tr '\n' ' ')
  osascript -e "display notification \"${names:-health check failed}\" with title \"Restaker health alert\"" >/dev/null 2>&1
fi
exit "$code"
