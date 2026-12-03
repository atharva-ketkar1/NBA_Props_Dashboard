#!/usr/bin/env bash
# Pull the VM's generated data files (backend/data/current + archive) into the
# matching local folders, so local JSON-mode dev isn't running on stale data.
# Mirrors the VM, so stale local-only files get deleted too.
# Usage: backend/scripts/pull_vm_data.sh
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/../.." && pwd)"

HOST="oracle-nba"
REMOTE_DIR="NBA_Dashboard"
LOCAL_DATA="$REPO_ROOT/backend/data"

echo "Pulling data from $HOST:~/$REMOTE_DIR/backend/data -> $LOCAL_DATA"
rsync -az --delete -e ssh "$HOST:~/$REMOTE_DIR/backend/data/current/" "$LOCAL_DATA/current/"
rsync -az --delete -e ssh "$HOST:~/$REMOTE_DIR/backend/data/archive/" "$LOCAL_DATA/archive/"

echo "Done. Local data synced from the VM."

# Mirror current/ to the private archive repo so it has an off-machine copy too.
# This only touches the fixed "current-data" release (overwritten in place on
# every run) -- it never creates a new release or touches the dated cold-archive
# snapshots (season-2025-26, snapshot-*) that backend/scripts/snapshot.py owns.
if command -v gh >/dev/null 2>&1; then
    echo "Pushing current/ to the private archive repo..."
    python3 "$SCRIPT_DIR/push_current_data.py" || echo "Warning: push to archive repo failed, continuing."
else
    echo "gh CLI not found; skipping push to archive repo."
fi
