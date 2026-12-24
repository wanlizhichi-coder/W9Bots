#!/usr/bin/env bash
# Safely sync W9Bots scripts, bot playbooks, and built custom frontend dist across multiple machines.
#
# Configure target hosts via W9_SYNC_HOSTS (comma-separated `ssh_host:/remote/path` entries), e.g.:
#   W9_SYNC_HOSTS="my-server:/Users/me/W9Bots,my-laptop:/Users/me/W9Bots" ./scripts/w9/sync-bots.sh
#
# SAFETY INVARIANT:
#   NEVER overwrites or deletes runtime memory/state (MEMORY.md, state/, logs/, gateway data) on any machine.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/../.." && pwd)"
SRC_DIR="${W9BOTS_DIR:-$REPO_ROOT}"
DIST_DIR="${W9BOTS_DIST_DIR:-$SRC_DIR/apps/web/dist}"
RAW_HOSTS="${W9_SYNC_HOSTS:-}"

if [[ -z "$RAW_HOSTS" ]]; then
  echo "ERROR: Set W9_SYNC_HOSTS (comma-separated 'ssh_host:/remote/path') before running." >&2
  exit 1
fi

IFS=',' read -r -a HOSTS <<< "$RAW_HOSTS"

for target in "${HOSTS[@]}"; do
  target="$(echo "$target" | xargs)"
  [[ -z "$target" ]] && continue
  host="${target%%:*}"
  dest="${target#*:}"
  echo "==> Syncing W9Bots assets to $host ($dest)"
  ssh -o BatchMode=yes -o ConnectTimeout=8 "$host" \
    "mkdir -p '$dest/scripts/w9' '$dest/apps/w9-gateway' '$dest/frontend/dist' '$dest/bots/chief-of-staff/scripts' '$dest/bots/chief-of-staff/state/latest' '$dest/bots/chief-of-staff/logs'"

  rsync -avz --exclude '.DS_Store' --exclude 'data/' \
    "$SRC_DIR/apps/w9-gateway/" "$host:$dest/apps/w9-gateway/"
  rsync -avz --exclude '.DS_Store' \
    "$SRC_DIR/scripts/w9/" "$host:$dest/scripts/w9/"

  # Sync bot definitions & scripts (NEVER overwrite MEMORY.md, state/, logs/)
  rsync -avz --exclude '.DS_Store' --exclude 'MEMORY.md' --exclude 'state/' --exclude 'logs/' \
    "$SRC_DIR/bots/chief-of-staff/" "$host:$dest/bots/chief-of-staff/"

  if [[ -f "$DIST_DIR/index.html" ]]; then
    rsync -avz --delete --exclude '.DS_Store' \
      "$DIST_DIR/" "$host:$dest/frontend/dist/"
  fi

  echo "OK synced -> $host"
done
