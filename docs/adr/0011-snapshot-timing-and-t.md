# ADR-0011: What a snapshot means, and the working assumption on T until V10

- **Status:** Accepted for timing. The T definition is provisional until V10 settles it (3 agreeing days).
- **Date:** 2026-12-05

## Context

The mirror's `/network/stake` and `/network/nodes` mix two periods in one response. Reading them as one
day gives rates that are off by a day, and golden tests that fail for no reason.

## Decision: timing

For the snapshot taken in period D (after the NODESTAKEUPDATE at D's midnight):

| Field                                  | Refers to                      |
| -------------------------------------- | ------------------------------ |
| `max_staking_reward_rate_per_hbar` (R) | period D − 1                   |
| `max_total_reward` / R = T             | rewarded stake of period D − 1 |
| node `reward_rate_start`               | rate paid for period D − 1     |
| node `stake_rewarded`, `stake`         | start of period D              |

So the rate a node pays for D is `nodeRate(R(D), stake_rewarded in snapshot D, max_stake)`, published
in snapshot D + 1. The golden test and `agent report` compare exactly that, as integers. A switch on
day D sets `stakePeriodStart = D`, so day D earns nothing on either node (V8 checks this on mainnet).

## Decision: T until V10

Until V10 gives the same clear answer on 3 consecutive days, gains and fees use only the **published**
R. Restaker never projects R forward from its own estimate of T.

## Evidence so far

- Source: `EndOfStakingPeriodUpdater` (hiero-consensus-node @51e42c3) sums `stakeRewardStart` over every
  known node id, deleted ones included. That predicts that removed-node stake **counts** in T.
- Mirror, period 20792: T(Dec 4) = 8,962,540,421 HBAR; Σ live `stake_rewarded` at the start of Dec 5 =
  8,602,426,730 HBAR. The 360.1M difference is close to the 339.16M of removed-node stake from the
  crawl, but the two figures are from different days, so this is suggestive, not proof. V10 compares
  T(Dec 5) with Σ live at the start of Dec 5, from the snapshot of 2026-12-06.
- `checkPublishedRate` reproduces the published R = 4967 for Dec 4 exactly from T and the reserve.

## In this repo

`packages/core/src/snapshot.ts` (field naming: `previousRate`, `previousRewardedStakeHbar`),
`self-check.ts` (`checkPublishedRate`, `observeV10`, `settleV10`), `apps/agent` `report`.
