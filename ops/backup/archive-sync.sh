#!/bin/sh
# Snapshot archive backup (build plan Phase 4, task B3): copies the local snapshot archive to
# s3://$ARCHIVE_BUCKET/archive/ with `aws s3 sync --exact-timestamps`, then lists the bucket and checks
# that every local file is there with the same size.
#
# Usage: archive-sync.sh [--execute] [ARCHIVE_DIR]
#   Without --execute: a dry run (aws s3 sync --dryrun) that prints what would be copied; the listing
#   check still runs and reports what is missing remotely.
#   ARCHIVE_DIR defaults to $RESTAKER_ARCHIVE_DIR, else data/archive under the current directory.
# Env: ARCHIVE_BUCKET (bucket name only), plus the usual AWS CLI credentials and region.
# Never deletes anything remotely: no --delete, and the archive files are content-addressed and
# immutable, so a sync only ever adds. Turn on bucket versioning so an overwrite is recoverable too.
# Exit: 0 ok (or dry run done), 1 verify failed after --execute, 2 error, 64 usage.
set -u

die() { printf 'archive-sync: %s\n' "$1" >&2; exit "${2:-2}"; }

execute=0
if [ "${1:-}" = "--execute" ]; then execute=1; shift; fi
[ $# -le 1 ] || die "usage: archive-sync.sh [--execute] [ARCHIVE_DIR]" 64
dir="${1:-${RESTAKER_ARCHIVE_DIR:-data/archive}}"
[ -d "$dir" ] || die "no archive directory at $dir" 64
bucket="${ARCHIVE_BUCKET:-}"
[ -n "$bucket" ] || die "set ARCHIVE_BUCKET (bucket name, no s3:// prefix)" 64
case "$bucket" in *[!a-z0-9.-]*) die "ARCHIVE_BUCKET is not a plain bucket name: $bucket" 64 ;; esac
command -v aws >/dev/null 2>&1 || die "the AWS CLI (aws) is not installed" 2
dest="s3://$bucket/archive/"

if [ "$execute" -eq 1 ]; then
  aws s3 sync "$dir" "$dest" --exact-timestamps --no-progress || die "aws s3 sync failed"
else
  printf 'archive-sync: DRY RUN (add --execute to copy)\n'
  aws s3 sync "$dir" "$dest" --exact-timestamps --no-progress --dryrun || die "aws s3 sync --dryrun failed"
fi

# Verify by listing: every local file must exist remotely with the same size.
tmp=$(mktemp -d) || die "mktemp failed"
trap 'rm -rf "$tmp"' EXIT
aws s3 ls "$dest" --recursive >"$tmp/remote"
rc=$?
# aws s3 ls exits 1 with no output when the prefix holds nothing yet (first dry run): an empty listing.
if [ "$rc" -ne 0 ] && { [ "$rc" -ne 1 ] || [ -s "$tmp/remote" ]; }; then die "aws s3 ls failed (exit $rc)"; fi
# "2026-12-06 10:00:00       1234 archive/pd-20792/x.json" → "pd-20792/x.json|1234" (keys have no spaces)
awk '{ k = $4; sub(/^archive\//, "", k); print k "|" $3 }' "$tmp/remote" | sort >"$tmp/remote.idx"
(cd "$dir" && find . -type f ! -name '.DS_Store' | sed 's|^\./||' | sort) >"$tmp/local.list"
local_n=0
missing=0
while IFS= read -r f; do
  local_n=$((local_n + 1))
  size=$(wc -c <"$dir/$f" | tr -d ' ')
  remote=$(awk -F'|' -v k="$f" '$1 == k { print $2 }' "$tmp/remote.idx")
  if [ "$remote" != "$size" ]; then
    missing=$((missing + 1))
    printf 'archive-sync: not in the bucket (or size differs): %s (local %s, remote %s)\n' "$f" "$size" "${remote:-none}"
  fi
done <"$tmp/local.list"
remote_n=$(wc -l <"$tmp/remote.idx" | tr -d ' ')
printf 'archive-sync: %s local files, %s objects under %s, %s missing or different\n' \
  "$local_n" "$remote_n" "$dest" "$missing"
if [ "$missing" -ne 0 ] && [ "$execute" -eq 1 ]; then exit 1; fi
exit 0
