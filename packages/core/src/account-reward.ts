import type { StakingConfig } from "./config.ts";
import { DEFAULT_STAKING_CONFIG } from "./config.ts";
import type { Period, RatePerHbar, Tinybar } from "./units.ts";
import { wholeHbar } from "./units.ts";

/** stakePeriodStart / stakeAtStartOfLastRewardedPeriod sentinel: "not set". */
export const NOT_SET = -1;

/**
 * StakingRewardsApi.clampedStakePeriodStart: a start older than the stored history is moved to
 * the oldest period that still pays, so at most numStoredPeriods periods are ever paid (365-day forfeit).
 */
export function clampedStakePeriodStart(start: Period, current: Period, numStoredPeriods: number): Period {
  if (start > NOT_SET && start < current - numStoredPeriods) return current - numStoredPeriods - 1;
  return start;
}

/**
 * The periods an account is paid for when a payout triggers during `current`:
 * start + 1 … current − 1, inclusive. The current period never pays (it is not over), and the
 * period recorded as stakePeriodStart never pays either — which is why a switch day earns nothing.
 */
export function rewardedPeriods(
  stakePeriodStart: Period,
  current: Period,
  numStoredPeriods: number,
): { first: Period; last: Period } | undefined {
  if (stakePeriodStart <= NOT_SET) return undefined;
  const start = clampedStakePeriodStart(stakePeriodStart, current, numStoredPeriods);
  const first = start + 1;
  const last = current - 1;
  return first <= last ? { first, last } : undefined;
}

export interface AccountRewardInput {
  /** The period in which the payout is triggered. */
  currentPeriod: Period;
  /** Account stakePeriodStart; NOT_SET if it never staked to a node. */
  stakePeriodStart: Period;
  /** balance + stakedToMe now, tinybar. */
  totalStake: Tinybar;
  /** Stake at the start of the first unpaid period if the balance changed since; NOT_SET otherwise. */
  stakeAtStartOfLastRewardedPeriod?: Tinybar;
  /** The node's published rate for a period (reward_rate_start of the next snapshot). */
  rateFor: (period: Period) => RatePerHbar;
  /** The staked node no longer exists: everything pending is forfeited. */
  nodeDeleted?: boolean;
  declineReward?: boolean;
}

/**
 * Pending staking reward, tinybar. Port of StakingRewardsApi.computeRewardFromDetails and
 * rewardFor (hiero-consensus-node @51e42c3), with the reward-sum history replaced by
 * per-period rates: Σ rate(p) × wholeHbar(stake) over the rewarded periods, where the first
 * period uses stakeAtStartOfLastRewardedPeriod when it is set.
 */
export function accountReward(
  input: AccountRewardInput,
  config: StakingConfig = DEFAULT_STAKING_CONFIG,
): Tinybar {
  if (input.nodeDeleted || input.declineReward) return 0n;
  const span = rewardedPeriods(input.stakePeriodStart, input.currentPeriod, config.numStoredPeriods);
  if (!span) return 0n;
  const stake = wholeHbar(input.totalStake);
  const firstStakeRaw = input.stakeAtStartOfLastRewardedPeriod ?? BigInt(NOT_SET);
  const firstStake = firstStakeRaw === BigInt(NOT_SET) ? stake : wholeHbar(firstStakeRaw);
  let total = firstStake * input.rateFor(span.first);
  for (let p = span.first + 1; p <= span.last; p++) total += stake * input.rateFor(p);
  return total;
}
