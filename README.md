# Restaker (working name)

A non-custodial agent for Hedera native staking. It finds HBAR staked to a node that pays less than the
full network rate (a removed node, or a node over its 450M HBAR cap), proposes a move to a node with
room, and the holder signs the move in their own wallet. Every decision, cost and fee is recorded on a
public HCS ledger.

The full design is in [`buildplan.md`](buildplan.md). This repository is in **Phase 1** (verify, then
build the foundation).

> Nothing here is investment advice. No fees are charged; fees wait for legal opinions (ADR-0008).

## What works today

- **Reward engine** (`packages/core`): HIP-782 network rate R with the network's rounding, node rates
  with the 450M cap, the account reward window with the switch-day forfeit and the 365-day clamp,
  move economics, crowding projections, the success-fee assessment, and a published-R self-check.
  Checked against real mainnet payouts and an independent Python oracle.
- **Mirror pipeline** (`packages/hedera`): ordered sources with failover, backoff that respects
  `Retry-After`, full pagination, the NODESTAKEUPDATE period detector, and the snapshot fetcher.
- **Agent** (`apps/agent`): a write-once, content-addressed daily archive and a daemon that captures
  each period at 00:00:20 UTC.
- **Read-only account checker** on live mainnet data.
- **Postgres**: migrations, an append-only audit log, and `db-import`, which copies the archive into
  the database and queues each day's `snapshot` message in the HCS ledger outbox (nothing is
  submitted until the KMS key and the ledger topic exist).
- **Staking moves (V12):** `apps/api` builds the move bytes with SDK 2.90.1; `apps/web` (SDK 2.79.0)
  checks them before any wallet sees them. Wallet signing waits for a Reown project ID (V1).
- **HCS ledger plumbing:** message builders, signed single-chunk topic messages through an external
  signer (KMS after V11), mirror confirmation, and an outbox writer that never submits twice.
- **`agent health`:** missed period, archive integrity, mirror lag, outbox backlog, agent balance.

## Quick start

Needs Node ≥ 22.12 and pnpm 10.33 (`corepack enable`).

```sh
pnpm install
pnpm check                    # pins, typecheck, lint, format, tests

# Check any account against today's snapshot (read-only, public mirror)
pnpm --filter @restaker/agent agent check 0.0.10223690

# Archive today's snapshot, verify the archive, and print the verification report
pnpm --filter @restaker/agent agent snapshot
pnpm --filter @restaker/agent agent verify
pnpm --filter @restaker/agent agent report

# Run the daily capture loop (see ops/launchd for a macOS service template)
pnpm --filter @restaker/agent agent daemon
```

Configuration is by environment variables; see [`.env.example`](.env.example). The archive goes to
`data/archive` at the workspace root unless `RESTAKER_ARCHIVE_DIR` is set. A local Postgres is in
[`compose.yaml`](compose.yaml):

```sh
docker compose up -d --wait
MIGRATION_DATABASE_URL=postgres://restaker:restaker-local-only@127.0.0.1:5432/restaker \
  pnpm --filter @restaker/db db:migrate
DATABASE_URL=postgres://restaker_app:restaker-app-local-only@127.0.0.1:5432/restaker \
  pnpm --filter @restaker/agent agent db-import
```

The database tests run when `TEST_MIGRATION_DATABASE_URL` and `TEST_DATABASE_URL` are set (as in CI).

Example (2026-12-05, period 20792):

```
Account 0.0.10223690 on 2026-12-05 (period 20792)
  Status:        removed: staked to a node that no longer exists: earning 0%
  Staked to:     node_id 27 (removed)
  Stake:         1074882 HBAR (whole HBAR count)
  Rate now:      0 tinybar/HBAR/day (0.00% APR) vs full 4967 (1.81%)
  Loss:          53.38938894 HBAR a day, 19487.12696310 HBAR a year
```

## Layout

| Path                | What                                                                              |
| ------------------- | --------------------------------------------------------------------------------- |
| `packages/core`     | Pure functions and schemas. No SDK, no I/O.                                       |
| `packages/hedera`   | Mirror client, failover, period detector, snapshots, move and ledger transactions |
| `packages/db`       | drizzle-orm schema, migrations, grants, archive store, ledger outbox              |
| `apps/agent`        | CLI and daemon: snapshot, verify, report, check, db-import, health, ledger writer |
| `apps/api`          | Fastify API: prepares staking-move bytes (SDK 2.90.1)                             |
| `apps/web`          | Next.js app on the wallet stack (SDK 2.79.0)                                      |
| `tools/check-pins`  | Fails CI on non-exact versions or broken plan pins                                |
| `docs/adr`          | Architecture decision records                                                     |
| `docs/verification` | V1–V14 gating tests and the M1 reserve measurement                                |
| `ops/launchd`       | macOS service template for the snapshot daemon                                    |

## Principles

- **Money is integer tinybar.** No floats anywhere; mirror JSON is parsed losslessly (ADR-0010).
- **No mocks of chain data.** Tests run on byte-exact mainnet snapshots under
  `packages/core/test/fixtures/mainnet`, served by a local replay server with injected faults.
- **Only the published R** is used for gains and fees until V10 settles how T is defined (ADR-0011).
- **The holder signs every move** (ADR-0001). The LLM explains; it never computes or moves money
  (ADR-0005).
