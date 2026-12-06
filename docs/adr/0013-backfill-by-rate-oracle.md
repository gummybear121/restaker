# ADR-0013: Back-fill past node rates by rate oracle; the public mirror has no history

- **Status:** Accepted. The owner said go for the 365-day run on 2026-12-06 (ADR-0014).
- **Date:** 2026-12-05. Method amended 2026-12-06 after the first 365-day run (see Amendment).

## Context

Phase 1 task D4 rebuilds node rates for the last 365 days, for back-tests (Phase 2 task B2) and the golden
node-rate test. Section 3.4 lists three sources: Hgraph GraphQL on `node_stake` (unverified, V13 a, needs a
key), rate-oracle reconstruction, and Restaker's own archive going forward.

Checked on mainnet 2026-12-05: the public mirror's `/network/stake` and `/network/nodes` ignore `timestamp`
and return today's period. Past snapshots cannot be read from it.

## Decision

Use rate oracles until V13 (a) is answered:

- An account paid on two consecutive days is an exact oracle. The payout made in period q, after one in
  period q − 1, pays period q − 1 alone, and equals `wholeHbar(balance at 00:00 UTC of q − 1) × rate_N(q − 1)`,
  where N is the node the account was staked to **during q − 1**, not the node it is staked to today.
- N and the stake come from the account's own history on the mirror
  (`/api/v1/accounts/{id}?timestamp=lte:<00:00 UTC>`), read at 00:00 UTC of both q − 1 and q. The day counts
  for node N only if both readings show `staked_node_id` = N and `decline_reward` = false, and the q reading
  shows `stake_period_start` = q − 2 (the network last rewarded it in q − 1, so the next payout covers
  q − 1 alone). The stake is the balance in the q − 1 reading.
- The division must be exact; a remainder rejects the day. So does a rate above the network maximum, and two
  oracles that disagree on the same node and day (the day then gets no rate). Nothing is rounded or
  interpolated.
- For a node under its cap the rate is R, so one oracle on any such node gives R for the day.

Verified: 0.0.10928850 (node 20, 0.0.23) gives exact rates for each of periods 20786–20791
(2404, 2400, 2403, 2403, 2400, 2401). The 20791 rate equals node 20's `reward_rate_start` in the independently
archived pd-20792 snapshot. Under the amended rule the same account gives the same six rates.

## Amendment (2026-12-06): the node comes from history, not from today

The first 365-day run (31 nodes, 2,555 rates) logged 68 conflicts: two candidates that both divided exactly
but gave different rates for the same node and day. Cause: the old rule took today's `staked_node_id` as
the node and trusted every period after the last CRYPTOUPDATEACCOUNT, and that search failed.

- The mirror's `/transactions?account.id=` search walks back in time slices of about 60 days and returns an
  empty page with a `next` link when a slice has nothing. The runner read one page (`limit=1`), so any
  update older than about 60 days was invisible (every `stakedSince` the run found was ≥ 20736).
- The `account.id` filter matches payers and transfers only: an update paid by another account, with no
  reward transfer, is not found at all (checked on mainnet updates of 0.0.10979236 and 0.0.10796264).

Evidence: 0.0.1892873 is on node 4 today, but its history shows node 1 until its update on 2026-08-31
(period 20696). For period 20464 it was paid 73,605,453,760 tinybar on a stake of 20,001,482 HBAR: exactly 3680,
node 1's rate that day (node 1's own oracles agree), while node 4 was at 6849, the maximum. Its other 16
conflicts on node 4 (20670–20695, 4878–5023 vs 5232–5311) are node 1's over-cap rates too; 0.0.136693 (node 30
now, node 1 until 20708) produced the identical series on node 30. Every conflict in the run has the same
shape; the history shows each odd account on the node whose rate it gave: 0.0.1892875 (node 5 until 20696),
0.0.2967244 (node 0 until 20674), 0.0.838335 (node 5 until 20533), 0.0.4866708 (node 0 until 20596),
0.0.6390313 and 0.0.2941198 (node 1 until 20602 and 20620), 0.0.10026773 (node 0 on 20464). The hypotheses that did not hold:
staked-to-me stake would break exactness (and cannot be listed: the mirror has no `staked_to_me` field and
rejects a `staked_account_id` filter); the boundary balance and single-period detection checked out
(the history's balance equals `/balances` at 00:00 UTC; `stake_period_start` confirms one period).

The same fault also produced silent errors that no conflict exposed: 0.0.10060577 (node 3 until 20600) and
0.0.5760858 (node 29 until 20607) supplied node-4 rates for days they were elsewhere, and nothing flagged them because no other candidate
disagreed. A node-4 rerun under the amended rule (fix-check, 919 requests) kept 173 of the 338 node-4 days,
each with the same rate as before, and logged 0 conflicts; 0.0.35303 alone turned out to be on node 3 for
165 of its days. Results from the 2026-12-06 run (`rate-oracle`, v1) are therefore not trusted;
the amended runner writes `rate-oracle-v2` and never resumes v1 files.

## Consequences

- Cost: per oracle account, one rewards page per 100 days plus one history read per period boundary it needs
  (consecutive days share them; a day on another node costs one), about 370 serial requests for a daily-paid
  account over a year, far under the 40 RPS budget from V13 (b). The CRYPTOUPDATEACCOUNT search and the
  separate balance read are gone.
- Rates only. For a node over its cap the rate bounds its rewarded stake (`rate = floor(R × max / S)`); for a
  node under its cap the stake stays unknown. Back-tests can therefore score uplift on reconstructed days but
  not capacity, until the own archive or Hgraph supplies stakes.
- Coverage depends on finding a daily-paid account per over-cap node and one for R. Candidates come from the
  account crawl (also held for a go).

## In this repo

`packages/core/src/rate-oracle.ts` (`singlePeriodPayouts`, `rateFromPayout`, `oracleObservations`,
`mergeOracleRates`) and `apps/agent/src/backfill/` (`runRateOracle`; entry
`tsx src/backfill/rate-oracle-main.ts <account> [days] [--now <ISO time>] [--record <dir>]`). Tests replay real responses in
`apps/agent/test/fixtures/rate-oracle/`.

## Result of the 365-day run (2026-12-06, rate-oracle-v2)

- Periods 20428 to 20792, 31 nodes, up to 10 oracle accounts each, 12,751 serial requests at 10 per second or less. Output: `~/.restaker/backfill/rates-v2-2026-12-06/rates.json`.
- **3,048 node-day rates, 0 conflicts.** Nodes 7 and 25 reached 80% coverage; the other 29 are short (median about 13%), because few large holders claim daily.
- **362 of 365 days have at least one rate. On 352 days two or more nodes agree on the highest rate**, which is the full network rate R for a node under its cap. Back-tests can therefore use R for almost every day, and node-specific rates where an oracle exists.
- The first run (v1, `rates-2026-12-06`) is superseded: it counted days when the oracle was on another node.
