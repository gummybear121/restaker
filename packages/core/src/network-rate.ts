import type { StakingConfig } from "./config.ts";
import { DEFAULT_STAKING_CONFIG } from "./config.ts";
import type { Dec } from "./decimal.ts";
import { dec, divideDown, mul, ONE, sub, truncate } from "./decimal.ts";
import type { RatePerHbar, Tinybar } from "./units.ts";
import { TINYBARS_PER_HBAR } from "./units.ts";

const MATH_CONTEXT_DIGITS = 8;

/**
 * b = clamp(unreserved, 0, threshold) / threshold, to 8 significant digits rounding down.
 * 1 means 0.0.800 is at or above its HIP-782 threshold.
 */
export function balanceRatio(
  unreservedBalance: Tinybar,
  config: StakingConfig = DEFAULT_STAKING_CONFIG,
): Dec {
  const threshold = config.rewardBalanceThreshold;
  if (threshold <= 0n) return ONE;
  const clamped = unreservedBalance < 0n ? 0n : unreservedBalance > threshold ? threshold : unreservedBalance;
  return divideDown(clamped, threshold, MATH_CONTEXT_DIGITS);
}

/** The HIP-782 reserve factor b(2 − b). */
export function reserveFactor(
  unreservedBalance: Tinybar,
  config: StakingConfig = DEFAULT_STAKING_CONFIG,
): Dec {
  const b = balanceRatio(unreservedBalance, config);
  return mul(b, sub(dec(2n), b));
}

export interface NetworkRateInput {
  /** T: total rewarded stake at the start of the ending period, tinybar. */
  totalStakeRewardStart: Tinybar;
  /** 0.0.800 balance minus pending rewards, tinybar. */
  unreservedBalance: Tinybar;
}

/**
 * R, the maximum tinybar-per-HBAR reward rate for a staking period:
 *
 *   R = trunc(perHbarRewardRate × b(2 − b) × min(1, maxStakeRewarded / T))
 *
 * A line-for-line port of EndOfStakingPeriodUpdater.rewardRateGiven and
 * rescaledPerHbarRewardRate (hiero-consensus-node @51e42c3). Moving stake between
 * live nodes leaves T, and so R, unchanged; adding reward stake lowers R once T > 6.5B HBAR.
 */
export function networkRate(
  input: NetworkRateInput,
  config: StakingConfig = DEFAULT_STAKING_CONFIG,
): RatePerHbar {
  const T = input.totalStakeRewardStart;
  if (T < TINYBARS_PER_HBAR) return 0n;
  const stakeScale =
    config.maxStakeRewarded >= T ? ONE : divideDown(config.maxStakeRewarded, T, MATH_CONTEXT_DIGITS);
  const factor = reserveFactor(input.unreservedBalance, config);
  return truncate(mul(mul(dec(config.perHbarRewardRate), factor), stakeScale));
}

/**
 * T in whole HBAR as the network itself recorded it: max_total_reward = R × floor(T / 1e8)
 * (EndOfStakingPeriodUtils.newNodeStakeUpdate). Returns undefined when R is 0.
 */
export function impliedRewardedStakeHbar(maxTotalReward: bigint, rate: RatePerHbar): bigint | undefined {
  if (rate === 0n) return undefined;
  if (maxTotalReward % rate !== 0n) throw new Error("max_total_reward is not a multiple of the rate");
  return maxTotalReward / rate;
}
