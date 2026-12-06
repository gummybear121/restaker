# Restaker: hackathon submission (ETHGlobal Agentic Markets)

> Build plan task H. Freeze: 2026-12-06 15:00 UTC. Everything below is a real artefact that anyone can
> re-check, or it is marked **not done** with the reason. **Restaker has no fee revenue yet** (see
> [Why there is no revenue yet](#why-there-is-no-revenue-yet)).
>
> **Approved by the owner on 2026-12-06** (before the freeze).

## What it is

Restaker is a non-custodial agent for Hedera native staking. Each UTC day it reads every consensus node's
stake and reward rate, finds holder accounts that are losing staking rewards, and prepares a one-field
`AccountUpdateTransaction` (`stakedNodeId`) that the holder signs in their own wallet. It never holds a
user key. The business model is a success fee of 15% of the _extra_ reward for 12 months after a move,
pulled through a capped HBAR allowance. Every decision, cost and fee is written to a public HCS topic.

**The problem, measured on mainnet (2026-12-05):**

- 2,968 accounts holding 339.16M HBAR are staked to node IDs that no longer exist. They earn 0%.
  Moving them is worth about 6.15M HBAR a year in total.
- Node 0.0.23 carries 930.66M HBAR of rewarded stake against the 450M cap, so it pays 2401 tinybar per
  HBAR per day while nodes with room pay 4967 (1.81% APR). Six nodes are over the cap.
- No wallet or tool automates node choice today.

## What works now (Phase 1, day 2)

| Artefact                                                                                            | How to check it                                            |
| --------------------------------------------------------------------------------------------------- | ---------------------------------------------------------- |
| **Read-only account checker on live mainnet**                                                       | `pnpm --filter @restaker/agent agent check 0.0.10223690`   |
| **Public checker and node-health pages** (`/`, `/check`, `/move`) served from live mainnet data     | `apps/web`, API routes `/v1/mainnet/*` (task E6)           |
| **Two consecutive days archived** (2026-12-05 and 2026-12-06), zero gaps, every hash re-verified    | `agent verify`                                             |
| **Golden node-rate test: 31 of 31 nodes match exactly** (projected rate = next day's published)     | `agent report`                                             |
| **V10 day 1 of 3**: stake on removed nodes counts in T (353,139,349 HBAR beyond live nodes)         | `docs/verification/V10.md`                                 |
| **Daily snapshot archive**, content-addressed, captured at 00:00:20 UTC by a daemon                 | `agent snapshot`, then `agent verify` re-hashes every file |
| **Reward engine** (`packages/core`): network rate, node rate, whole-HBAR stake, 365-day clamp, fee  | `pnpm test`                                                |
| **Payouts reproduced exactly** for 8 real daily-claiming accounts on 7 nodes                        | `packages/core/test/payout-reproduction.test.ts`           |
| **Staking-move bytes** built server-side (SDK 2.90.1) and checked in the web app (SDK 2.79.0)       | `docs/verification/V12.md`                                 |
| **Postgres store and HCS ledger outbox**: both days stored, `snapshot:20792` and `:20793` queued    | `agent db-import`, `docs/verification/`                    |
| **Health checks** every 10 min: missed period, archive, mirror lag, outbox, KMS, agent balance      | `agent health`                                             |
| **Public mirror limits measured** (V13): no 429 up to 49 RPS; `balance=false` breaks the filter     | `docs/verification/V13.md`                                 |
| **Allocator `wf-v1` and back-test harness** over archived days                                      | `packages/core`                                            |
| **Account crawl** (≥10k HBAR, ≤10 req/s, stops if the mirror drops the balance filter); not run yet | `agent crawl-accounts --max-pages 1`                       |
| **KMS signing (V11) tooling** with the negative control; ledger topic and key-list bootstrap        | `docs/verification/V11.md`, `docs/ops/agent-bootstrap.md`  |
| **Cost accounting**: each ledger message's charged fee is booked; one `cost:hcs` message per day    | `agent ledger-costs`                                       |

Example from the checker (2026-12-05, period 20792):

```
Account 0.0.10223690 on 2026-12-05 (period 20792)
  Status:        removed: staked to a node that no longer exists: earning 0%
  Staked to:     node_id 27 (removed)
  Stake:         1074882 HBAR (whole HBAR count)
  Rate now:      0 tinybar/HBAR/day (0.00% APR) vs full 4967 (1.81%)
  Loss:          53.38938894 HBAR a day, 19487.12696310 HBAR a year
```

**Payout reproduction.** For 0.0.29, 0.0.21, 0.0.5694847, 0.0.7974714, 0.0.838563, 0.0.837380,
0.0.10441094 and 0.0.10088476, the staking reward paid on 2026-12-05 equals the published node rate from
the 2026-12-05 snapshot × the whole-HBAR balance read from mirror history at 2026-12-04 00:00 UTC,
**to the tinybar**. The stake comes from history, not from the payout, so the test cannot pass by
construction. All inputs are saved mainnet responses with their URLs and SHA-256 hashes.

**Archive anchor.** The 2026-12-05 snapshot has digest
`13fbcd6967037a2788443b470091a555396b7950ec769b40fe98e0711a7f6b06` and the 2026-12-06 snapshot
`1419e9f84e08ae7a72a4361a343e703b368eed39dfc09c172fe7d989703692cf` (R = 4971). Both ledger messages
are queued and will be the first messages on the topic. The first one is:

```json
{
  "p": "restaker",
  "v": 1,
  "id": "snapshot:20792",
  "pd": 20792,
  "ts": "2026-12-05T14:15:10.829Z",
  "t": "snapshot",
  "R": "4967",
  "T": "896254042100000000",
  "b": "1",
  "nodes": 31,
  "sha": "13fbcd6967037a2788443b470091a555396b7950ec769b40fe98e0711a7f6b06",
  "src": "public-mainnet"
}
```

## Agent account and HCS ledger

<!-- Fill in only with real IDs once V11 passes. Delete this section's "not done" lines when they exist. -->

- **Agent account:** not done. The agent's key must live in AWS KMS, never in a file (build plan
  Section 3.6). The KMS signing recipe is gating test V11, not yet run.
- **Ledger topic:** not done, for the same reason: its submit key is a KMS key and the topic has no
  admin key, so a topic created with a temporary key could never be fixed.
- **Ready for when they exist:** message builders for `snapshot`, `algo`, `capital` and `cost`;
  single-chunk signed topic messages through an external signer; mirror confirmation; an outbox writer
  that never submits a message twice.

## Why there is no revenue yet

The Hedera staking protocol makes success-fee revenue impossible before this deadline, even with
customers:

1. A move on day D forfeits day D's reward.
2. Extra reward accrues from D+1 and is paid only on the next payout trigger after 00:00 UTC on D+2.
3. The success fee is assessed monthly on realised extra reward.

Restaker has no customers yet, and it will not create builder-funded "customers" to show activity:
builder funding is tagged `capital` on the ledger and kept out of revenue, and fee payers are checked
for funding links to the builder before their fees count.

## Economics (from the build plan, Section 7)

|                                         |                                               |
| --------------------------------------- | --------------------------------------------- |
| Holder pays per move                    | ≈ $0.00022 (CryptoUpdate)                     |
| Fee on 1M HBAR moved off a removed node | 2,719 HBAR a year (≈ $121)                    |
| Fee on 1M HBAR moved off 0.0.23         | 1,405 HBAR a year (≈ $63)                     |
| All segments at 100% capture            | ≈ $56.5k a year                               |
| Realistic (5% capture)                  | ≈ $2.8k a year                                |
| Known fixed cost                        | ≈ $50–110 a month (paid mirror, LLM cap, HCS) |

This is a small, honest utility business unless it wins wallet or custodian distribution. Every gain
and fee scales with the network rate R, which falls when the 0.0.800 reserve drops below 85M HBAR
(HIP-782); the agent records the reserve daily (measurement M1).

## Architecture

```
packages/core     pure reward engine, schemas, ledger messages (no SDK, no I/O)
packages/hedera   mirror client with failover, period detector, snapshots, transactions (SDK 2.90.1)
packages/db       Postgres via drizzle-orm: archive store, append-only audit log, ledger outbox
apps/agent        CLI and daemon: snapshot, verify, report, check, db-import, health, crawl-accounts,
                  ledger-write, ledger-costs, bootstrap, v11; and, built but not yet run on mainnet
                  (no clients, no agent account): reconcile, propose, payout-keeper, fee-engine
                  (mainnet: shadow only), allowances, pnl-daily, reserve-monitor, node-events,
                  shadow-check, weekly-metrics, control (kill switch), ops
apps/api          prepares staking-move bytes for the holder's wallet
apps/web          Next.js app on the wallet stack (SDK 2.79.0)
```

Signing stays with the holder. The agent's own key (for ledger messages and fee pulls) is held in
AWS KMS. Amounts are integer tinybar end to end; the engine matches the network's own rounding.

## Setup

See the [README](../../README.md): Node ≥ 22.12, pnpm 10.33, `pnpm install`, `pnpm check`.

## What is next

The gating tests V1–V14 (wallets, allowances, schedules, payout triggers, KMS) decide the final design.
Results are recorded in [`docs/verification/`](../verification/README.md) with transaction IDs.
