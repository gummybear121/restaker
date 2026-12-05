# ADR-0013: Back-fill past node rates by rate oracle; the public mirror has no history

- **Status:** Accepted for the method. **The 365-day run is held** until the owner says go (no sustained
  public-mirror load without a go).
- **Date:** 2026-12-05

## Context

Phase 1 task D4 rebuilds node rates for the last 365 days, for back-tests (Phase 2 task B2) and the golden
node-rate test. Section 3.4 lists three sources: Hgraph GraphQL on `node_stake` (unverified, V13 a, needs a
key), rate-oracle reconstruction, and Restaker's own archive going forward.

Checked on mainnet 2026-12-05: the public mirror's `/network/stake` and `/network/nodes` ignore `timestamp`
and return today's period. Past snapshots cannot be read from it.

## Decision

Use rate oracles until V13 (a) is answered:

- An account staked to node N and paid on two consecutive days is an exact oracle for N. The payout made in
  period q, after one in period q − 1, pays period q − 1 alone, and equals
  `wholeHbar(balance at 00:00 UTC of q − 1) × rate_N(q − 1)`.
- The division must be exact; a remainder rejects the day. So does a period before the account's last
  CRYPTOUPDATEACCOUNT (the node may have changed), a rate above the network maximum, and two oracles that
  disagree on the same node and day. Nothing is rounded or interpolated.
- For a node under its cap the rate is R, so one oracle on any such node gives R for the day.

Verified: 0.0.10928850 (node 20, 0.0.23) gives exact rates for each of periods 20786–20791
(2404, 2400, 2403, 2403, 2400, 2401). The 20791 rate equals node 20's `reward_rate_start` in the independently
archived pd-20792 snapshot.

## Consequences

- Cost: per oracle account, one rewards page per 100 days plus one balance read per usable day (about 370
  serial requests for a year), far under the 40 RPS budget from V13 (b).
- Rates only. For a node over its cap the rate bounds its rewarded stake (`rate = floor(R × max / S)`); for a
  node under its cap the stake stays unknown. Back-tests can therefore score uplift on reconstructed days but
  not capacity, until the own archive or Hgraph supplies stakes.
- Coverage depends on finding a daily-paid account per over-cap node and one for R. Candidates come from the
  account crawl (also held for a go).

## In this repo

`packages/core/src/rate-oracle.ts` (`singlePeriodPayouts`, `rateFromPayout`, `oracleObservations`,
`mergeOracleRates`) and `apps/agent/src/backfill/` (`runRateOracle`; entry
`tsx src/backfill/rate-oracle-main.ts <account> [days] [--record <dir>]`). Tests replay real responses in
`apps/agent/test/fixtures/rate-oracle/`.
