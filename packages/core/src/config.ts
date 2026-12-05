import type { RatePerHbar, Tinybar } from "./units.ts";

/**
 * Network staking properties that drive reward math.
 *
 * Defaults are the StakingConfig.java defaults at hiero-consensus-node commit
 * 51e42c3db2095235f60d9fd1e4fa6f00fc18e41f. Mainnet may override any of them in
 * file 0.0.121; that read is verification test V9. Until V9 passes, the engine
 * is config-driven and cross-checks what /network/stake publishes
 * (see `configMismatches`).
 */
export interface StakingConfig {
  /** staking.periodMins */
  periodMins: number;
  /** staking.rewardHistory.numStoredPeriods: periods older than this are forfeited. */
  numStoredPeriods: number;
  /** staking.perHbarRewardRate: maximum tinybar per HBAR per period (2.5% APR). */
  perHbarRewardRate: RatePerHbar;
  /** staking.startThreshold */
  startThreshold: Tinybar;
  /** staking.rewardBalanceThreshold: 0.0.800 unreserved balance at which b = 1 (HIP-782). */
  rewardBalanceThreshold: Tinybar;
  /** staking.maxStakeRewarded: total rewarded stake above which R is scaled down. */
  maxStakeRewarded: Tinybar;
  /** staking.minStake */
  minStake: Tinybar;
  /** staking.maxStake: per-node cap; rewarded stake above it dilutes that node's rate. */
  maxStake: Tinybar;
  /** staking.requireMinStakeToReward */
  requireMinStakeToReward: boolean;
}

export const DEFAULT_STAKING_CONFIG: Readonly<StakingConfig> = Object.freeze({
  periodMins: 1440,
  numStoredPeriods: 365,
  perHbarRewardRate: 6849n,
  startThreshold: 25_000_000_000_000_000n,
  rewardBalanceThreshold: 8_500_000_000_000_000n,
  maxStakeRewarded: 650_000_000_000_000_000n,
  minStake: 0n,
  maxStake: 45_000_000_000_000_000n,
  requireMinStakeToReward: false,
});

/** The subset of /network/stake that echoes network properties. */
export interface PublishedStakingProperties {
  maxStakeRewarded: Tinybar;
  rewardBalanceThreshold: Tinybar;
  startThreshold: Tinybar;
  periodMins: number;
  numStoredPeriods: number;
}

/**
 * Names of properties where the mirror's published value differs from the engine config.
 * A non-empty result means a network property changed: freeze proposals and re-run V9
 * (build plan Section 5, Phase 4 runbook "Formula drift").
 */
export function configMismatches(config: StakingConfig, published: PublishedStakingProperties): string[] {
  const out: string[] = [];
  if (config.maxStakeRewarded !== published.maxStakeRewarded) out.push("maxStakeRewarded");
  if (config.rewardBalanceThreshold !== published.rewardBalanceThreshold) out.push("rewardBalanceThreshold");
  if (config.startThreshold !== published.startThreshold) out.push("startThreshold");
  if (config.periodMins !== published.periodMins) out.push("periodMins");
  if (config.numStoredPeriods !== published.numStoredPeriods) out.push("numStoredPeriods");
  return out;
}
