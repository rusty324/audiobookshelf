#!/usr/bin/env bash
#
# Seeds both fork instances (docker-compose.yml: fork-vue, fork-react) with a
# COPY of your official Audiobookshelf instance's data: users, libraries,
# listening progress, bookmarks, collections, playlists, settings, plus the
# covers and per-item metadata from its metadata folder.
#
# Usage (from the repository root):
#   scripts/seed-fork-instances.sh <official-config-dir> <official-metadata-dir> [--overwrite] [--force]
#
#   <official-config-dir>    host folder the official container mounts at /config
#   <official-metadata-dir>  host folder the official container mounts at /metadata
#   --overwrite              replace existing data under ./fork-data
#   --force                  copy even if an official container seems to be running
#
# Stop the official instance first (`docker compose stop` in its folder) so
# the database is not copied mid-write, and start it again afterwards. The
# official folders are only read, never changed.
#
# The copy is a one-off snapshot: the fork instances and the official one
# diverge from then on. Re-run with --overwrite to refresh it.
#
# The fork must run the same server version as the official instance (or
# newer): an older server cannot safely open a database a newer one wrote.

set -euo pipefail

die() {
  echo "error: $*" >&2
  exit 1
}

OVERWRITE=0
FORCE=0
ARGS=()
for arg in "$@"; do
  case "$arg" in
    --overwrite) OVERWRITE=1 ;;
    --force) FORCE=1 ;;
    -h | --help)
      sed -n '2,25p' "$0" | sed 's/^# \{0,1\}//'
      exit 0
      ;;
    -*) die "unknown option $arg" ;;
    *) ARGS+=("$arg") ;;
  esac
done
[ "${#ARGS[@]}" -eq 2 ] || die "expected <official-config-dir> <official-metadata-dir> (see --help)"

SRC_CONFIG="${ARGS[0]%/}"
SRC_METADATA="${ARGS[1]%/}"
DEST_ROOT="./fork-data"

[ -f docker-compose.yml ] && [ -d server ] || die "run this from the repository root"
[ -f "$SRC_CONFIG/absdatabase.sqlite" ] || die "$SRC_CONFIG/absdatabase.sqlite not found: is that the official config folder?"
[ -d "$SRC_METADATA" ] || die "$SRC_METADATA not found"

# Refuse to copy a database that may be mid-write
if [ "$FORCE" -eq 0 ] && command -v docker >/dev/null 2>&1; then
  RUNNING="$(docker ps --format '{{.Names}} ({{.Image}})' 2>/dev/null | grep -i 'advplyr/audiobookshelf' || true)"
  if [ -n "$RUNNING" ]; then
    echo "An official Audiobookshelf container is running:" >&2
    echo "  $RUNNING" >&2
    die "stop it first (docker compose stop, in its folder) so the database is not copied mid-write, or pass --force"
  fi
fi

for instance in vue react; do
  for kind in config metadata; do
    dest="$DEST_ROOT/$instance/$kind"
    if [ -d "$dest" ] && [ -n "$(ls -A "$dest" 2>/dev/null)" ]; then
      [ "$OVERWRITE" -eq 1 ] || die "$dest is not empty; pass --overwrite to replace the fork instance's data"
    fi
  done
done

for instance in vue react; do
  echo "Seeding fork-$instance ..."
  for kind in config metadata; do
    rm -rf "${DEST_ROOT:?}/$instance/$kind"
    mkdir -p "$DEST_ROOT/$instance/$kind"
  done

  # Config: the database (and its journal, if one is left behind)
  cp -p "$SRC_CONFIG"/absdatabase.sqlite* "$DEST_ROOT/$instance/config/"

  # Metadata: covers and per-item metadata. Skip what is rebuilt on demand or
  # belongs to the official instance alone: cache, logs, streams, backups.
  tar -C "$SRC_METADATA" \
    --exclude=./cache --exclude=./logs --exclude=./streams --exclude=./backups \
    -cf - . | tar -C "$DEST_ROOT/$instance/metadata" -xf -
done

echo
echo "Done. Both fork instances start with a copy of the official data."

# The library folder paths stored in the database are paths INSIDE the
# container. The fork containers must mount the media at the same paths.
DB="$DEST_ROOT/vue/config/absdatabase.sqlite"
QUERY="SELECT DISTINCT path FROM libraryFolders ORDER BY path;"
PATHS=""
if command -v sqlite3 >/dev/null 2>&1; then
  PATHS="$(sqlite3 "$DB" "$QUERY" 2>/dev/null || true)"
elif command -v python3 >/dev/null 2>&1; then
  PATHS="$(python3 -c "import sqlite3,sys; print('\n'.join(r[0] for r in sqlite3.connect(sys.argv[1]).execute(sys.argv[2])))" "$DB" "$QUERY" 2>/dev/null || true)"
fi
echo
if [ -n "$PATHS" ]; then
  echo "Library folders in the copied database (paths inside the container):"
  echo "$PATHS" | sed 's/^/  /'
  echo
  echo "docker-compose.yml mounts the audiobooks at \${AUDIOBOOKS_MOUNT:-/audiobooks}."
  echo "If the audiobook folder above is not /audiobooks, set AUDIOBOOKS_MOUNT in .env to match."
else
  echo "Could not read the library folder paths (needs sqlite3 or python3)."
  echo "Make sure AUDIOBOOKS_MOUNT matches where the official container mounts the audiobooks."
fi
echo
echo "Next: start the official instance again, then: docker compose up -d --build"
