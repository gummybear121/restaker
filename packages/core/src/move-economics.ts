import type { RatePerHbar, Tinybar } from "./units.ts";
import { wholeHbar } from "./units.ts";

/**
 * Allocator wf-v1 starting parameters (build plan Section 3.3). Tuned later by back-tests and
 * published in an HCS `algo` message whenever they change.
 */
export interface AllocatorParams {
  /** β: capacity buffer below max_stake, basis points. */
  bufferBps: bigint;
  /** δ: minimum rate gap as a share of R, basis points (hysteresis). */
  hysteresisBps: bigint;
  /** H: horizon over which the gain must beat G_min, days. */
  horizonDays: bigint;
  /** G_min = minGainMultiple × the forfeited day. */
  minGainMultiple: bigint;
  /** Days of reward lost by a move. 1 per the code reading; V8 confirms or sets it to 0. */
  forfeitDays: bigint;
}

export const WF_V1_PARAMS: Readonly<AllocatorParams> = Object.freeze({
  bufferBps: 1_000n,
  hysteresisBps: 200n,
  horizonDays: 30n,
  minGainMultiple: 5n,
  forfeitDays: 1n,
});

export interface MoveEconomics {
  /** Extra reward per day after the move, tinybar. */
  dailyGain: Tinybar;
  /** Reward lost on the switch day(s), tinybar. */
  forfeit: Tinybar;
  /** Days of gain needed to recover the forfeit; 0 when nothing is forfeited; undefined if never. */
  breakevenDays: bigint | undefined;
}

/**
 * A move on day D forfeits day D at the old rate, whatever the hour (StakePeriodManager sets
 * stakePeriodStart = D); the new rate is earned from D+1.
 */
export function moveEconomics(
  stake: Tinybar,
  rateOld: RatePerHbar,
  rateNew: RatePerHbar,
  params: AllocatorParams = WF_V1_PARAMS,
): MoveEconomics {
  const hbar = wholeHbar(stake);
  const dailyGain = hbar * (rateNew - rateOld);
  const forfeit = hbar * rateOld * params.forfeitDays;
  let breakevenDays: bigint | undefined;
  if (forfeit === 0n) breakevenDays = 0n;
  else if (dailyGain > 0n) breakevenDays = (forfeit + dailyGain - 1n) / dailyGain;
  return { dailyGain, forfeit, breakevenDays };
}

export type MoveVerdict = "move" | "below-hysteresis" | "below-min-gain" | "no-gain";

/**
 * Section 3.3 step 4: a candidate moves only if
 *   hysteresis:   R − rate_old ≥ δ
 *   minimum gain: (R − rate_old) × H ≥ G_min = minGainMultiple × rate_old × forfeitDays
 * (both sides per whole HBAR, so stake cancels). Removed nodes have rate_old = 0 and always move.
 */
export function moveVerdict(
  networkRate: RatePerHbar,
  rateOld: RatePerHbar,
  params: AllocatorParams = WF_V1_PARAMS,
): MoveVerdict {
  const gap = networkRate - rateOld;
  if (gap <= 0n) return "no-gain";
  if (gap * 10_000n < networkRate * params.hysteresisBps) return "below-hysteresis";
  if (gap * params.horizonDays < params.minGainMultiple * rateOld * params.forfeitDays)
    return "below-min-gain";
  return "move";
}
