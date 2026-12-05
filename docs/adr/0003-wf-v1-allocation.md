# ADR-0003: Allocation `wf-v1`, capacity-aware water-filling with buffer, hysteresis and move limits

- **Status:** Accepted (build plan Section 3.3). The forfeit parameter is gated by V8. The minimum-gain
  parameters are questioned by ADR-0012.
- **Date:** 2026-12-05

## Context

A node pays the full R until its rewarded stake passes `max_stake` (450M HBAR), then its rate falls as
1/S. Allocation is therefore a bin-filling problem. Each move forfeits the switch day, so moves have a
real cost and must be throttled.

## Decision

Deterministic algorithm in `packages/core`, run after each snapshot:

1. Eligible targets exclude nodes that are not in the snapshot, were touched by NODEUPDATE or NODEDELETE
   or created in the last 14 days, carry a confirmed "leaving" flag, swung by more than 10% of
   `max_stake` day over day in the last 14 days, or would exceed `max_stake × (1 − β)` after allocation.
2. Capacity `cap_j = max(0, max_stake_j × (1 − β) − stake_rewarded_j − assigned_j)`.
3. A candidate (rate < R, or removed node) moves only if `R − rate_old ≥ δ` and
   `b × (R − rate_old) × H ≥ G_min` with `G_min = 5 × b × rate_old`.
4. Largest stake first, each to the eligible node with the lowest fill that still fits it. Recompute the
   source node's projected rate after each assignment (crowding).
5. Limits: one move per client per 30 days; at most 50% of a node's capacity per period; stop moving
   off a node once its projected rate is within δ of R.

Starting parameters: β = 10%, δ = 2% of R, H = 30 days, G_min = 5 × the forfeited day.

## Consequences

- Accounts above `450M × (1 − β)` cannot be placed; 0.0.10928850 (793.8M HBAR) is the only live case.
  Splitting is a B2B conversation.
- Proposals go out right after 00:00 UTC; signing closes at 23:45 UTC; idempotency key (client, period).
- Moving removed-node stake to live nodes lowers R for everyone **if** that stake is not already in T
  (V10, ADR-0011).

## In this repo

`move-economics.ts` (`WF_V1_PARAMS`, `moveVerdict`), `node-rate.ts` (`nodeRoom`), `projection.ts`
(`projectAfterMoves`). The full allocator with the history-based filters is Phase 2.
