# Backups and the restore drill (Phase 4, task B3)

Three scripts. All are POSIX `sh`, take their settings from the environment and never touch the live database
except to read it.

| Script             | What it does                                                                                                                                                                                                                                                                                                                       |
| ------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pg-backup.sh`     | `pg_dump --format=custom` of `DATABASE_URL` to `TARGET_DIR/<db>-YYYYMMDDTHHMMSSZ.dump`, a `.sha256` beside it (`shasum -c` format), keeps the newest `KEEP` (default 14). Writes to `.partial` first, so a failed dump never looks like the newest one.                                                                            |
| `restore-drill.sh` | Verifies the newest dump's sha256, restores it into a **new** database `restaker_restore_drill` on the same server, compares row counts of every table and an md5 over the rows of `periods`, `node_snapshots`, `ledger_outbox`, `costs` with the live database, prints PASS/FAIL. The scratch database is always dropped on exit. |
| `archive-sync.sh`  | `aws s3 sync --exact-timestamps` of the snapshot archive to `s3://$ARCHIVE_BUCKET/archive/`, then lists the bucket and checks every local file is there with the same size. Dry run unless `--execute`. Never deletes remotely (no `--delete`).                                                                                    |

## Usage

Local development (Postgres in the `restaker-dev-postgres-1` container; no local `pg_dump` needed):

```sh
export DATABASE_URL=postgres://restaker:restaker-local-only@127.0.0.1:5432/restaker
export PG_DUMP_VIA_DOCKER=restaker-dev-postgres-1   # unset: use the local pg_dump / psql / pg_restore

ops/backup/pg-backup.sh ~/.restaker/backups                 # KEEP=30 to keep more
ops/backup/restore-drill.sh ~/.restaker/backups             # restores the newest dump
ops/backup/restore-drill.sh --fresh ~/.restaker/backups     # takes a dump first, then restores it

ARCHIVE_BUCKET=<bucket> ops/backup/archive-sync.sh                    # dry run of data/archive
ARCHIVE_BUCKET=<bucket> ops/backup/archive-sync.sh --execute ~/.restaker/archive
```

Exit codes: `0` ok / PASS, `1` FAIL (or dump failed, or files missing in the bucket after `--execute`), `2` error,
`64` usage. `restore-drill.sh` compares against the live database _now_, so writes between the dump and the
comparison show up as a row-count or checksum MISMATCH: use `--fresh` to keep that window to seconds.

`DATABASE_URL` is passed on the command line of `pg_dump`/`psql`; that is fine for the local container. For
production use a `~/.pgpass` file (mode 600) and a URL without the password.

## Scheduling (launchd)

Not installed automatically. A daily backup at 00:30 local time and a weekly drill (Sunday 01:00), as user agents,
following the same rules as `ops/launchd/` (the repo must live outside `~/Documents`, `~/Desktop` and `~/Downloads`
for launchd to read it, for example `~/.restaker/app`; replace `REPO_DIR` and `HOME_DIR` with absolute paths):

```xml
<!-- ~/Library/LaunchAgents/com.restaker.pg-backup.plist -->
<plist version="1.0">
<dict>
  <key>Label</key><string>com.restaker.pg-backup</string>
  <key>ProgramArguments</key>
  <array>
    <string>/bin/sh</string>
    <string>REPO_DIR/ops/backup/pg-backup.sh</string>
    <string>HOME_DIR/.restaker/backups</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <!-- the dev container's local-only password (compose.yaml); elsewhere use ~/.pgpass -->
    <key>DATABASE_URL</key><string>postgres://restaker:restaker-local-only@127.0.0.1:5432/restaker</string>
    <key>PG_DUMP_VIA_DOCKER</key><string>restaker-dev-postgres-1</string>
    <key>KEEP</key><string>14</string>
    <key>PATH</key><string>/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin</string>
  </dict>
  <key>StartCalendarInterval</key><dict><key>Hour</key><integer>0</integer><key>Minute</key><integer>30</integer></dict>
  <key>StandardOutPath</key><string>HOME_DIR/.restaker/backup.log</string>
  <key>StandardErrorPath</key><string>HOME_DIR/.restaker/backup.log</string>
</dict>
</plist>
```

The drill agent is the same with `restore-drill.sh --fresh` as the program, `Label` `com.restaker.restore-drill`,
`StartCalendarInterval` `{Weekday 0, Hour 1, Minute 0}` and log `HOME_DIR/.restaker/restore-drill.log`. The archive
sync is the same again with `archive-sync.sh --execute HOME_DIR/.restaker/archive`, `ARCHIVE_BUCKET` and the AWS
profile (`AWS_PROFILE`) in `EnvironmentVariables`, hourly (`StartInterval` 3600). Then
`launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/<file>.plist`. Copy the dumps off the machine too (they
are on the same disk as the database): `aws s3 cp` the newest dump and its `.sha256` to a separate prefix, or put
`~/.restaker/backups` in an off-machine backup.

## Drill result (2026-12-06, local dev database)

Run against the dev container `restaker-dev-postgres-1` (Postgres 17.12). The live database `restaker` was only
read; the scratch database was created, restored, compared and dropped. Dumps went to a scratch directory outside
the repo.

```text
$ ops/backup/pg-backup.sh ~/restaker-backups
pg-backup: ~/restaker-backups/restaker-20261206T065208Z.dump (96388 bytes, sha256 252d68cedbd819bba804d45172b72eb15e5cfbd124888b5e90fa986cf0e9a360)

$ ops/backup/restore-drill.sh ~/restaker-backups
restore-drill: dump ~/restaker-backups/restaker-20261206T065208Z.dump (96388 bytes)
restore-drill: created scratch database restaker_restore_drill
restore-drill: restored in 0s

table                                           live rows     restored  result
drizzle.__drizzle_migrations                            3            3  ok
public.account_scans                                    0            0  ok
public.audit_log                                       22           22  ok
public.capital                                          0            0  ok
public.clients                                          0            0  ok
public.consents                                         0            0  ok
public.costs                                            0            0  ok
public.executions                                       0            0  ok
public.fee_assessments                                  0            0  ok
public.fee_collections                                  0            0  ok
public.ledger_outbox                                    2            2  ok
public.llm_calls                                        0            0  ok
public.network_config                                   0            0  ok
public.network_snapshots                                2            2  ok
public.node_events                                      0            0  ok
public.node_snapshots                                   4            4  ok
public.nodes                                           31           31  ok
public.notifications                                    0            0  ok
public.operator_controls                                0            0  ok
public.payout_triggers                                  0            0  ok
public.periods                                          2            2  ok
public.proposals                                        0            0  ok
public.schedules                                        0            0  ok

checksum             live md5                           restored md5                       result
periods              4ebd4188452d0f5098f270da0cd066bf   4ebd4188452d0f5098f270da0cd066bf   ok
node_snapshots       b6461d44a819bd62addff57aff54813b   b6461d44a819bd62addff57aff54813b   ok
ledger_outbox        30a84e14ba57bd37344fc380cea47bf5   30a84e14ba57bd37344fc380cea47bf5   ok
costs                d41d8cd98f00b204e9800998ecf8427e   d41d8cd98f00b204e9800998ecf8427e   ok

RESULT: PASS (23 tables row-counted, 4 checksummed, dump restaker-20261206T065208Z.dump)
restore-drill: dropped scratch database restaker_restore_drill
```

A second run ten minutes later with `--fresh` (dump `restaker-20261206T070151Z.dump`) also gave
`RESULT: PASS (23 tables row-counted, 4 checksummed)`. The `periods`, `node_snapshots` and `ledger_outbox`
checksums had changed in between because other work had written to the dev database. That is the reason for
`--fresh`.

Negative checks run the same day: a dump with one byte appended fails the sha256 check (exit 1, nothing restored);
`DRILL_TABLES="periods nosuchtable"` prints `MISMATCH` and `RESULT: FAIL`; `KEEP=2` removed the two oldest of four
dumps and left other files alone; after every run `restaker_restore_drill` no longer existed. `archive-sync.sh` was
exercised only against a stand-in `aws` command (dry run, a size mismatch giving exit 1 after `--execute`, a clean
listing giving exit 0): the AWS CLI is not installed here and no bucket exists yet.

## Still to do on AWS

- Create the archive bucket with versioning on and default encryption; optionally Object Lock (governance mode)
  so even a mistaken sync cannot destroy history. Give the backup role `s3:ListBucket` and `s3:PutObject` on
  `archive/*` only (no delete).
- Install the AWS CLI on the backup host, run `archive-sync.sh` (dry run, then `--execute`) and keep the output.
- Production Postgres (RDS): turn on automated backups with point-in-time recovery. The same scripts work with
  `DATABASE_URL` pointing at RDS and `PG_DUMP_VIA_DOCKER` unset (local `pg_dump` 17); the drill then creates and
  drops `restaker_restore_drill` on that instance, so its role needs `CREATEDB`. Also restore an RDS snapshot to a
  new instance once a quarter and run the drill against it.
