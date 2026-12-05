import type { StakingConfig } from "./config.ts";
import { DEFAULT_STAKING_CONFIG } from "./config.ts";
import type { RatePerHbar, Tinybar } from "./units.ts";

export interface NodeRateInput {
  /** R for the period (networkRate). */
  networkRate: RatePerHbar;
  /** The node's rewarded stake at the start of the period (mirror `stake_rewarded` one snapshot earlier). */
  stakeRewardStart: Tinybar;
  /** The node's max_stake. */
  maxStake: Tinybar;
  /** The node's consensus weight `stake`; only used when requireMinStakeToReward is on. */
  stake?: Tinybar;
  /** True for a removed node_id: it pays nothing and its pending rewards are forfeited. */
  deleted?: boolean;
}

/**
 * The tinybar-per-HBAR rate a node pays its stakers for one period.
 *
 * Port of EndOfStakingPeriodUtils.computeExtendedRewardSumHistory (hiero-consensus-node @51e42c3):
 * a node over its cap pays floor(R × maxStake / stakeRewardStart), shared by all its stakers.
 * Only rewarded stake counts; declined stake never dilutes the rate.
 */
export function nodeRate(input: NodeRateInput, config: StakingConfig = DEFAULT_STAKING_CONFIG): RatePerHbar {
  const R = input.deleted ? 0n : input.networkRate;
  const rewardable =
    config.requireMinStakeToReward && input.stake !== undefined
      ? input.stakeRewardStart < input.stake
        ? input.stakeRewardStart
        : input.stake
      : input.stakeRewardStart;
  let rate = 0n;
  if (rewardable > 0n) {
    rate = R;
    if (input.stakeRewardStart > input.maxStake) {
      rate = (rate * input.maxStake) / input.stakeRewardStart;
    }
  }
  return rate < config.perHbarRewardRate ? rate : config.perHbarRewardRate;
}

/**
 * Rewarded stake a node can still take before its rate drops below R, keeping a buffer β
 * (build plan Section 3.3): max(0, maxStake × (1 − β) − stakeRewarded). β is in basis points.
 */
export function nodeRoom(stakeRewarded: Tinybar, maxStake: Tinybar, bufferBps: bigint): Tinybar {
  if (bufferBps < 0n || bufferBps > 10_000n) throw new RangeError(`buffer out of range: ${bufferBps} bps`);
  const usable = (maxStake * (10_000n - bufferBps)) / 10_000n;
  return usable > stakeRewarded ? usable - stakeRewarded : 0n;
}
