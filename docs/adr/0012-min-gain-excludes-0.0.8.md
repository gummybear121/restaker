# ADR-0012: wf-v1's minimum-gain rule excludes 0.0.8 and 0.0.34, but Section 7.5 counts their revenue

- **Status:** **Proposed: needs the owner's decision.** No parameter has been changed.
- **Date:** 2026-12-05

## The inconsistency

wf-v1 (ADR-0003) moves a candidate only if `(R − rate_old) × H ≥ 5 × rate_old` (the `b` cancels), with
H = 30. On the live rates of 2026-12-04 (R = 4967), computed with `moveVerdict` from `packages/core`:

| Source node  | rate_old | Gap  | H = 30         | H = 45         | Smallest H that passes |
| ------------ | -------- | ---- | -------------- | -------------- | ---------------------- |
| removed node | 0        | 4967 | move           | move           | any                    |
| 0.0.23       | 2401     | 2566 | move           | move           | 5 days                 |
| 0.0.8        | 4417     | 550  | below-min-gain | move           | 41 days                |
| 0.0.34       | 4838     | 129  | below-min-gain | below-min-gain | 188 days               |

Section 7.4 and 7.5 still count 0.0.8 (984k HBAR a year of extra reward, fee ≤ $6.6k) and 0.0.34
(about 217k HBAR, ≤ $1.5k) in revenue. Under wf-v1 as written, Restaker would never propose those moves.

## Options

1. **Keep H = 30 and G_min = 5 × forfeit.** Remove the 0.0.8 and 0.0.34 rows from the Section 7.5
   totals (about $8.1k less at 100% capture). The most conservative choice.
2. **Raise H to 45 days.** 0.0.8 qualifies (break-even about 8 days, so a 5× margin still holds over
   45 days); 0.0.34 stays excluded. Remove only the 0.0.34 row.
3. **Lower the multiple** (for example G_min = 3 × forfeit at H = 30). This also admits 0.0.8, but
   weakens the protection against gaps that close quickly. Both gaps are transient: 0.0.8 closes after
   about 56.5M HBAR of moves, 0.0.34 after about 11.5M.

## Recommendation

Option 2. It keeps the 5× margin on the forfeited day, matches the plan's revenue for 0.0.8, and is
honest about 0.0.34. Whatever is chosen is published as a new `algo` message (`wf-v1.x`) before the
first proposal, and back-tested in Phase 2.

## Where to change it

`WF_V1_PARAMS.horizonDays` and `minGainMultiple` in `packages/core/src/move-economics.ts`; Section 3.3
and 7.5 of the build plan.
