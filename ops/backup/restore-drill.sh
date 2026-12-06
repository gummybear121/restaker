#!/bin/sh
# Restore drill (build plan Phase 4, task B3): restores the newest dump in BACKUP_DIR into a NEW scratch
# database, restaker_restore_drill, on the same server, compares it with the live database and prints
# PASS or FAIL. The scratch database is created by this script and always dropped again on exit.
# The live database is only read.
#
# Usage: restore-drill.sh [--fresh] BACKUP_DIR
#   --fresh   first take a new dump with pg-backup.sh into BACKUP_DIR (narrows the window in which
#             writes to the live database make the comparison differ).
# Env:
#   DATABASE_URL         the live database (read only here)
#   PG_DUMP_VIA_DOCKER   container to run psql / pg_restore in (e.g. restaker-dev-postgres-1); unset: local
#   PG_MAINTENANCE_DB    database to connect to for CREATE/DROP DATABASE (default postgres)
#   DRILL_TABLES         tables compared by checksum (default "periods node_snapshots ledger_outbox costs")
# Checks: the dump's sha256 matches its .sha256 file; the restore succeeds with --exit-on-error; the
# restored database has the same tables (all non-system schemas) and the same row count in each; every
# DRILL_TABLES table has the same md5 over its rows (each row as text, sorted).
# Exit: 0 PASS, 1 FAIL, 2 error, 64 usage.
set -u

SCRATCH=restaker_restore_drill
here=$(cd "$(dirname "$0")" && pwd)

die() { printf 'restore-drill: %s\n' "$1" >&2; exit "${2:-2}"; }

fresh=0
if [ "${1:-}" = "--fresh" ]; then fresh=1; shift; fi
[ $# -eq 1 ] || die "usage: restore-drill.sh [--fresh] BACKUP_DIR" 64
dir="$1"
[ -n "${DATABASE_URL:-}" ] || die "set DATABASE_URL" 64

base="${DATABASE_URL%%\?*}"
query="${DATABASE_URL#"$base"}"
live_db="${base##*/}"
case "$live_db" in '' | *[!A-Za-z0-9_-]*) die "cannot read a database name from DATABASE_URL" 64 ;; esac
maint_db="${PG_MAINTENANCE_DB:-postgres}"
[ "$live_db" != "$SCRATCH" ] || die "DATABASE_URL points at the scratch database $SCRATCH" 64
[ "$maint_db" != "$SCRATCH" ] || die "PG_MAINTENANCE_DB must not be $SCRATCH" 64
scratch_url="${base%/*}/$SCRATCH$query"
maint_url="${base%/*}/$maint_db$query"
tables="${DRILL_TABLES:-periods node_snapshots ledger_outbox costs}"
for t in $tables; do
  case "$t" in *[!a-z0-9_]*) die "DRILL_TABLES: not a plain table name: $t" 64 ;; esac
done

if [ "$fresh" -eq 1 ]; then
  "$here/pg-backup.sh" "$dir" || die "fresh backup failed"
fi

# Newest dump of this database: names sort by time.
newest=$(ls "$dir" 2>/dev/null | grep "^$live_db-[0-9]\{8\}T[0-9]\{6\}Z\.dump\$" | sort | tail -n 1)
[ -n "$newest" ] || die "no $live_db-*.dump in $dir"
dump="$dir/$newest"
[ -f "$dump.sha256" ] || die "missing $dump.sha256"
if command -v shasum >/dev/null 2>&1; then
  (cd "$dir" && shasum -a 256 -c "$newest.sha256" >/dev/null) || die "sha256 mismatch for $dump" 1
else
  (cd "$dir" && sha256sum -c "$newest.sha256" >/dev/null) || die "sha256 mismatch for $dump" 1
fi

# psql / pg_restore, in the container or locally. stdin is passed through (pg_restore reads the dump).
pg() {
  if [ -n "${PG_DUMP_VIA_DOCKER:-}" ]; then docker exec -i "$PG_DUMP_VIA_DOCKER" "$@"
  else "$@"; fi
}
sql() { pg psql -X -q -A -t -F '|' -v ON_ERROR_STOP=1 --dbname="$1" -c "$2"; }

drop_scratch() {
  sql "$maint_url" "DROP DATABASE IF EXISTS $SCRATCH WITH (FORCE)" >/dev/null 2>&1
}
cleanup() {
  code=$?
  if drop_scratch; then printf 'restore-drill: dropped scratch database %s\n' "$SCRATCH"
  else printf 'restore-drill: WARNING: could not drop %s; drop it by hand\n' "$SCRATCH" >&2; fi
  exit "$code"
}
trap cleanup EXIT
trap 'exit 2' INT TERM HUP

printf 'restore-drill: dump %s (%s bytes)\n' "$dump" "$(wc -c <"$dump" | tr -d ' ')"
# A scratch database left by an interrupted run belongs to this script: drop it before starting.
drop_scratch || die "cannot drop a leftover $SCRATCH"
sql "$maint_url" "CREATE DATABASE $SCRATCH" >/dev/null || die "cannot create $SCRATCH"
printf 'restore-drill: created scratch database %s\n' "$SCRATCH"

started=$(date +%s)
pg pg_restore --exit-on-error --no-owner --dbname="$scratch_url" <"$dump" || die "pg_restore failed" 1
printf 'restore-drill: restored in %ss\n' "$(($(date +%s) - started))"

# Row count of every table outside the system schemas, one "schema.table|count" line each.
COUNTS="SELECT table_schema || '.' || table_name, (xpath('/row/c/text()', query_to_xml(format('SELECT count(*) AS c FROM %I.%I', table_schema, table_name), false, true, '')))[1]::text FROM information_schema.tables WHERE table_type = 'BASE TABLE' AND table_schema NOT IN ('pg_catalog', 'information_schema') ORDER BY 1"
checksum_sql() {
  printf "SELECT md5(coalesce(string_agg(t::text, chr(10) ORDER BY t::text), '')) || '|' || count(*) FROM public.%s t" "$1"
}

tmp=$(mktemp -d) || die "mktemp failed"
trap 'rm -rf "$tmp"; cleanup' EXIT
sql "$DATABASE_URL" "$COUNTS" >"$tmp/live" || die "cannot read the live database"
sql "$scratch_url" "$COUNTS" >"$tmp/restored" || die "cannot read the restored database"

fail=0
printf '\n%-44s %12s %12s  %s\n' "table" "live rows" "restored" "result"
# Union of both table lists, so a table missing on either side shows up.
cut -d'|' -f1 "$tmp/live" "$tmp/restored" | sort -u >"$tmp/names"
ntables=0
while IFS= read -r name; do
  ntables=$((ntables + 1))
  l=$(awk -F"|" -v n="$name" '$1 == n { print $2 }' "$tmp/live")
  r=$(awk -F"|" -v n="$name" '$1 == n { print $2 }' "$tmp/restored")
  if [ -n "$l" ] && [ "$l" = "$r" ]; then res=ok; else res=MISMATCH; fail=1; fi
  printf '%-44s %12s %12s  %s\n' "$name" "${l:-missing}" "${r:-missing}" "$res"
done <"$tmp/names"

printf '\n%-20s %-34s %-34s %s\n' "checksum" "live md5" "restored md5" "result"
nsums=0
for t in $tables; do
  nsums=$((nsums + 1))
  l=$(sql "$DATABASE_URL" "$(checksum_sql "$t")" 2>/dev/null | cut -d'|' -f1)
  r=$(sql "$scratch_url" "$(checksum_sql "$t")" 2>/dev/null | cut -d'|' -f1)
  if [ -n "$l" ] && [ "$l" = "$r" ]; then res=ok; else res=MISMATCH; fail=1; fi
  printf '%-20s %-34s %-34s %s\n' "$t" "${l:-missing}" "${r:-missing}" "$res"
done

echo
if [ "$fail" -eq 0 ]; then
  printf 'RESULT: PASS (%s tables row-counted, %s checksummed, dump %s)\n' "$ntables" "$nsums" "$newest"
  exit 0
fi
printf 'RESULT: FAIL (see MISMATCH above; writes to the live database after the dump also cause this: rerun with --fresh)\n'
exit 1
