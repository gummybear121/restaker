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
- **HCS ledger message schema v1** and the **Postgres schema** (not yet wired to a live topic or
  database).

## Quick start

Needs Node ≥ 22.12 and pnpm 10.33 (`corepack enable`).

```sh
pnpm install
pnpm ci                       # pins, typecheck, lint, format, tests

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
[`compose.yaml`](compose.yaml) (`docker compose up -d`).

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

| Path                | What                                                       |
| ------------------- | ---------------------------------------------------------- |
| `packages/core`     | Pure functions and schemas. No SDK, no I/O.                |
| `packages/hedera`   | Mirror client, failover, period detector, snapshot fetcher |
| `packages/db`       | drizzle-orm schema, local Postgres roles and grants        |
| `apps/agent`        | CLI and daemon: snapshot, verify, report, check            |
| `tools/check-pins`  | Fails CI on non-exact versions or broken plan pins         |
| `docs/adr`          | Architecture decision records                              |
| `docs/verification` | V1–V14 gating tests and the M1 reserve measurement         |
| `ops/launchd`       | macOS service template for the snapshot daemon             |

## Principles

- **Money is integer tinybar.** No floats anywhere; mirror JSON is parsed losslessly (ADR-0010).
- **No mocks of chain data.** Tests run on byte-exact mainnet snapshots under
  `packages/core/test/fixtures/mainnet`, served by a local replay server with injected faults.
- **Only the published R** is used for gains and fees until V10 settles how T is defined (ADR-0011).
- **The holder signs every move** (ADR-0001). The LLM explains; it never computes or moves money
  (ADR-0005).
