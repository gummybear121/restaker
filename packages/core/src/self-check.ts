import type { StakingConfig } from "./config.ts";
import { DEFAULT_STAKING_CONFIG } from "./config.ts";
import { networkRate } from "./network-rate.ts";
import type { Snapshot } from "./snapshot.ts";
import type { RatePerHbar } from "./units.ts";
import { TINYBARS_PER_HBAR, wholeHbar } from "./units.ts";

export interface RateSelfCheck {
  period: number;
  published: RatePerHbar;
  /** networkRate over every T consistent with max_total_reward (T is known only to whole HBAR). */
  computedMin: RatePerHbar;
  computedMax: RatePerHbar;
  ok: boolean;
  /**
   * True when the reserve is far enough above its threshold that b = 1 whatever the intraday
   * balance: the check is then exact. Otherwise it is advisory (the network used the 0.0.800
   * balance before this period's pending rewards, which the mirror does not publish).
   */
  exact: boolean;
}

/**
 * Daily self-check (Section 4.2 step 3, V9 fallback): recompute the published R of the previous
 * period from T and the reserve. A mismatch means a network property changed: freeze proposals.
 */
export function checkPublishedRate(
  snapshot: Snapshot,
  config: StakingConfig = DEFAULT_STAKING_CONFIG,
): RateSelfCheck {
  const T = snapshot.previousRewardedStakeHbar;
  const published = snapshot.previousRate;
  if (T === undefined) {
    return {
      period: snapshot.period - 1,
      published,
      computedMin: 0n,
      computedMax: 0n,
      ok: published === 0n,
      exact: true,
    };
  }
  // The network computed b from 0.0.800 minus pending rewards *before* adding this period's;
  // the mirror publishes it after. Published unreserved is a lower bound, plus all reserved an upper one.
  const unreservedLow = snapshot.unreservedBalance;
  const unreservedHigh = snapshot.unreservedBalance + snapshot.reservedRewards;
  const lo = networkRate(
    {
      totalStakeRewardStart: T * TINYBARS_PER_HBAR + TINYBARS_PER_HBAR - 1n,
      unreservedBalance: unreservedLow,
    },
    config,
  );
  const hi = networkRate(
    { totalStakeRewardStart: T * TINYBARS_PER_HBAR, unreservedBalance: unreservedHigh },
    config,
  );
  const exact = snapshot.unreservedBalance >= config.rewardBalanceThreshold;
  return {
    period: snapshot.period - 1,
    published,
    computedMin: lo,
    computedMax: hi,
    ok: published >= lo && published <= hi,
    exact,
  };
}

export type V10Verdict = "removed-stake-counts" | "removed-stake-excluded" | "unclear";

export interface V10Observation {
  /** Period whose T is examined. */
  period: number;
  /** T(period) in whole HBAR, recovered from the next snapshot. */
  rewardedStakeHbar: bigint;
  /** Σ stake_rewarded of live nodes at the start of the period, whole HBAR. */
  liveRewardedStakeHbar: bigint;
  /** T − Σ live: rewarded stake the network counts on nodes the mirror no longer lists. */
  hiddenStakeHbar: bigint;
  verdict: V10Verdict;
}

/** |T − Σ live| below this is "the same" (whole-HBAR truncation over 31 nodes is far smaller). */
const SAME_HBAR = 1_000n;
/** Removed-node rewarded stake in the ≥10k crawl was 339.16M; anything near it means it counts. */
const REMOVED_STAKE_FLOOR_HBAR = 300_000_000n;

/**
 * V10 (Section 5): does stake on removed nodes count in T? Needs snapshots D and D+1.
 * EndOfStakingPeriodUpdater sums stakeRewardStart over every known node id, deleted or not,
 * which predicts "removed-stake-counts". Three consecutive agreeing days settle it.
 */
export function observeV10(day: Snapshot, next: Snapshot): V10Observation {
  if (next.period !== day.period + 1)
    throw new Error(`periods ${day.period} and ${next.period} are not consecutive`);
  const T = next.previousRewardedStakeHbar;
  if (T === undefined) throw new Error(`period ${day.period} has R = 0`);
  const live = wholeHbar(day.liveRewardedStake);
  const hidden = T - live;
  const abs = hidden < 0n ? -hidden : hidden;
  let verdict: V10Verdict = "unclear";
  if (abs <= SAME_HBAR) verdict = "removed-stake-excluded";
  else if (hidden >= REMOVED_STAKE_FLOOR_HBAR) verdict = "removed-stake-counts";
  return {
    period: day.period,
    rewardedStakeHbar: T,
    liveRewardedStakeHbar: live,
    hiddenStakeHbar: hidden,
    verdict,
  };
}

/** V10 passes once the last three consecutive observations agree on a definite verdict. */
export function settleV10(observations: readonly V10Observation[]): V10Verdict {
  const last = observations.slice(-3);
  if (last.length < 3) return "unclear";
  const v = last[0]?.verdict;
  return v !== "unclear" && last.every((o) => o.verdict === v) ? (v ?? "unclear") : "unclear";
}
