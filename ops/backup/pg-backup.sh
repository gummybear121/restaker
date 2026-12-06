#!/bin/sh
# Postgres backup (build plan Phase 4, task B3): one pg_dump in custom format of DATABASE_URL into a
# timestamped file, its sha256 alongside, and only the newest KEEP dumps kept.
#
# Usage: pg-backup.sh TARGET_DIR
# Env:
#   DATABASE_URL         required, e.g. postgres://restaker:...@127.0.0.1:5432/restaker
#   KEEP                 dumps to keep in TARGET_DIR (default 14); older ones and their .sha256 go
#   PG_DUMP_VIA_DOCKER   container name: run pg_dump inside it (docker exec), e.g. restaker-dev-postgres-1;
#                        unset: the local pg_dump. Inside the dev container 127.0.0.1:5432 is the same
#                        server, so the same DATABASE_URL works either way.
# Output: TARGET_DIR/<db>-YYYYMMDDTHHMMSSZ.dump and .dump.sha256 (shasum -c format). The dump is written to
# a .partial file first, so a failed run never leaves a file that looks like the newest dump.
# Exit: 0 ok, 1 dump failed, 64 usage.
set -u

die() { printf 'pg-backup: %s\n' "$1" >&2; exit "${2:-1}"; }

[ $# -eq 1 ] || die "usage: pg-backup.sh TARGET_DIR" 64
target="$1"
[ -n "${DATABASE_URL:-}" ] || die "set DATABASE_URL" 64
keep="${KEEP:-14}"
case "$keep" in '' | *[!0-9]*) die "KEEP must be a positive integer" 64 ;; esac
[ "$keep" -ge 1 ] || die "KEEP must be at least 1" 64

# Database name from the URL: the last path segment, without any ?query.
base="${DATABASE_URL%%\?*}"
db="${base##*/}"
case "$db" in '' | *[!A-Za-z0-9_-]*) die "cannot read a database name from DATABASE_URL" 64 ;; esac

sha256_of() {
  if command -v shasum >/dev/null 2>&1; then shasum -a 256 "$1" | cut -d' ' -f1
  else sha256sum "$1" | cut -d' ' -f1; fi
}

mkdir -p "$target" || die "cannot create $target"
stamp=$(date -u +%Y%m%dT%H%M%SZ)
name="$db-$stamp.dump"
partial="$target/$name.partial"
[ ! -e "$target/$name" ] || die "$target/$name already exists (two runs in one second?)"

if [ -n "${PG_DUMP_VIA_DOCKER:-}" ]; then
  docker exec "$PG_DUMP_VIA_DOCKER" pg_dump --format=custom --compress=6 --dbname="$DATABASE_URL" >"$partial"
else
  command -v pg_dump >/dev/null 2>&1 || die "pg_dump not found (or set PG_DUMP_VIA_DOCKER)"
  pg_dump --format=custom --compress=6 --dbname="$DATABASE_URL" --file="$partial"
fi
status=$?
if [ "$status" -ne 0 ] || [ ! -s "$partial" ]; then
  rm -f "$partial"
  die "pg_dump failed (exit $status)"
fi

mv "$partial" "$target/$name" || die "cannot move the dump into place"
hash=$(sha256_of "$target/$name") || die "cannot hash the dump"
printf '%s  %s\n' "$hash" "$name" >"$target/$name.sha256"
size=$(wc -c <"$target/$name" | tr -d ' ')
printf 'pg-backup: %s (%s bytes, sha256 %s)\n' "$target/$name" "$size" "$hash"

# Retention: names sort by time, so everything before the newest KEEP goes.
count=$(ls "$target" | grep -c "^$db-[0-9]\{8\}T[0-9]\{6\}Z\.dump\$")
if [ "$count" -gt "$keep" ]; then
  ls "$target" | grep "^$db-[0-9]\{8\}T[0-9]\{6\}Z\.dump\$" | sort | head -n "$((count - keep))" |
    while IFS= read -r old; do
      rm -f "$target/$old" "$target/$old.sha256"
      printf 'pg-backup: removed old dump %s\n' "$old"
    done
fi
exit 0
