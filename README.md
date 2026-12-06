# Restaker

**Restaker finds HBAR that is earning less than it should and helps its holder fix it, without ever
holding their keys or their HBAR.**

Restaker is a non-custodial agent for Hedera native staking. Every day it checks the whole network,
finds holders who are losing staking rewards, and proposes a better node. The holder signs the move in
their own wallet. Restaker earns only when the holder earns more, and every decision, fee and cost is
published on a public Hedera ledger.

> Nothing here is investment advice. Mainnet fees are switched off until legal review is done
> ([ADR-0008](docs/adr/0008-compliance-posture.md)).

---

## The problem

On Hedera you stake by picking a node. Your HBAR never leaves your wallet, and the network pays you a
reward every day. But **the node you picked decides how much you earn**, and most wallets never tell you
when that choice goes bad.

There are three ways a holder quietly loses rewards:

1. **The node was removed.** Your HBAR stays staked to a node that no longer exists, and it earns
   **0%**. Nothing in the wallet warns you.
2. **The node is full.** Each node pays the full rate on at most 450M HBAR. Above that, everyone on the
   node shares a capped reward. A node holding twice its cap pays **about half** the normal rate.
3. **Rewards expire.** Rewards that are never paid out are dropped after **365 days**.

How big is it? From a full scan of every mainnet account holding 10,000 HBAR or more, on 2026-12-06:

| Problem                  | Accounts | HBAR staked | Rewards lost per year |
| ------------------------ | -------: | ----------: | --------------------: |
| Staked to a removed node |    2,962 |      338.9M |           ~6.15M HBAR |
| Staked to a full node    |    5,497 |       2.33B |           ~9.93M HBAR |
| Rewards close to expiry  |    4,027 |       77.9M |   at risk of expiring |

Example: account `0.0.10223690` holds about 1.07M HBAR on removed node 27. It loses **about 53 HBAR a
day, about 19,500 HBAR a year**.

## The solution

Restaker watches every account and node, every day, and does the work a careful holder would do by hand:

1. **Check.** At 00:00 UTC each day it takes a snapshot of the network: every node, its stake and the
   rate it pays. Anyone can check any account for free.
2. **Propose.** If you are losing rewards, Restaker picks a node with room. It moves you only when the
   gain clearly outweighs the one-day cost of switching, and it never sends so many holders to one node
   that the node fills up. You get a plain explanation of why.
3. **You sign.** The move is a normal staking update that **you sign in your own wallet** (HashPack,
   Kabila and others). Restaker never holds keys or HBAR.
4. **Keep watch.** It triggers payouts before rewards can expire, alerts you when your node is removed
   or filling up, and proposes the next move when needed.
5. **Show everything.** Each snapshot, decision, move, fee and cost goes onto a public Hedera
   Consensus Service topic. Anyone can replay it and check the numbers, including Restaker's own profit
   and loss.

### How Restaker is paid

- **Free tier:** the checker, the move button and alerts. No fee and no allowance.
- **Paid tier:** **15% of the extra reward** Restaker earned you, for 12 months after a move, billed
  monthly. If you earned nothing extra, you pay nothing. Payment is taken through a Hedera allowance that
  is **capped** at the projected fee, and you can revoke it at any time.

### Why you can trust it

- **Non-custodial:** you sign every move; Restaker cannot move your HBAR.
- **Pays only on success:** the fee is a share of the extra reward, worked out from public data.
- **Public and checkable:** the full history is on a public ledger topic, and the [`/ledger`](apps/web/src/app/ledger)
  page rebuilds it and re-checks every fee.
- **No guessing with money:** every number (rates, allocation, fees) comes from deterministic code tested
  against real mainnet payouts. An AI model only writes the plain-language explanations.

## How it works

```
00:00 UTC   snapshot ──► check rates ──► scan clients ──► propose moves ──► publish to the ledger
                                                               │
holder      sees the proposal ──► signs in own wallet ──► move lands on Hedera
                                                               │
hourly      reconcile moves, watch allowances and node events  │
monthly     assess the fee (15% of the extra reward) ──► collect it through the capped allowance
daily       payout keeper (no reward expires), holder alerts, profit and loss
```

## Status

| Area                                                                    | State                                                            |
| ----------------------------------------------------------------------- | ---------------------------------------------------------------- |
| Reward engine and account checker                                       | Built; checked against real mainnet payouts                      |
| Daily snapshots and archive                                             | Running on mainnet since 2026-12-05                              |
| Agent jobs (proposals, reconcile, payouts, fees, alerts, public ledger) | Built and tested; not yet live                                   |
| Website: checker, onboarding, dashboard, `/ledger`, `/faq`              | Built; wallet sign-in waits for a Reown project ID               |
| Verification on testnet (V1–V16)                                        | Partly done; the rest needs a funded testnet account and AWS KMS |
| First proposals                                                         | Around 2026-12-19, once the archive holds 14 days of snapshots   |
| Mainnet fees                                                            | Off until legal review and a security review                     |

The full plan, with every phase and verification test, is in [`buildplan.md`](buildplan.md).

## Try it

Needs Node 22.12 or newer and pnpm 10.33 (`corepack enable`).

```sh
pnpm install

# Check any mainnet account against today's snapshot (read-only, public mirror)
pnpm --filter @restaker/agent agent check 0.0.10223690
```

```
Account 0.0.10223690 on 2026-12-05 (period 20792)
  Status:        removed: staked to a node that no longer exists: earning 0%
  Staked to:     node_id 27 (removed)
  Stake:         1074882 HBAR (whole HBAR count)
  Rate now:      0 tinybar/HBAR/day (0.00% APR) vs full 4967 (1.81%)
  Loss:          53.38938894 HBAR a day, 19487.12696310 HBAR a year
```

## Run it locally

```sh
pnpm check                    # version pins, typecheck, lint, format and tests

# Snapshots
pnpm --filter @restaker/agent agent snapshot   # archive today's snapshot
pnpm --filter @restaker/agent agent verify     # re-check the archive
pnpm --filter @restaker/agent agent report     # print the day's report
pnpm --filter @restaker/agent agent daemon     # run every scheduled job (see ops/launchd)

# Website and API
pnpm --filter @restaker/web dev                # http://localhost:3000
pnpm --filter @restaker/api dev
```

The database is a local Postgres from [`compose.yaml`](compose.yaml):

```sh
docker compose up -d --wait
MIGRATION_DATABASE_URL=postgres://restaker:restaker-local-only@127.0.0.1:5432/restaker \
  pnpm --filter @restaker/db db:migrate
DATABASE_URL=postgres://restaker_app:restaker-app-local-only@127.0.0.1:5432/restaker \
  pnpm --filter @restaker/agent agent db-import
```

Settings are environment variables; see [`.env.example`](.env.example). Snapshots are archived to
`data/archive` unless `RESTAKER_ARCHIVE_DIR` is set. The database tests run when
`TEST_MIGRATION_DATABASE_URL` and `TEST_DATABASE_URL` are set, as in CI. Run
`pnpm --filter @restaker/agent agent help` for every agent command.

## Repository layout

| Path                | What it holds                                                                  |
| ------------------- | ------------------------------------------------------------------------------ |
| `packages/core`     | The reward engine, allocator, fee maths and ledger formats. Pure code, no I/O. |
| `packages/hedera`   | Mirror client with failover, period detector, snapshots, transactions          |
| `packages/db`       | Postgres schema, migrations and stores                                         |
| `apps/agent`        | The agent: CLI, daemon and every scheduled job                                 |
| `apps/api`          | API for the website: prepares moves, sign-in, the holder dashboard             |
| `apps/web`          | The website: checker, onboarding, dashboard, public ledger and FAQ             |
| `docs/adr`          | Architecture decision records                                                  |
| `docs/verification` | The gating tests V1–V16, with evidence                                         |
| `docs/ops`, `ops`   | Runbooks, backups and service templates                                        |

## Principles

- **The holder signs every move** ([ADR-0001](docs/adr/0001-holder-signs-every-move.md)).
- **Money is whole numbers of tinybar.** No floating point anywhere
  ([ADR-0010](docs/adr/0010-integer-tinybar-lossless-json.md)).
- **No mock chain data.** Tests run on byte-exact mainnet snapshots.
- **The AI explains; it never computes or moves money** ([ADR-0005](docs/adr/0005-llm-explains-only.md)).
- **Everything that matters is published** on the public ledger topic.
