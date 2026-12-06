import type { StakingConfig } from "./config.ts";
import { DEFAULT_STAKING_CONFIG } from "./config.ts";
import type { Dec } from "./decimal.ts";
import { balanceRatio, networkRate, reserveFactor } from "./network-rate.ts";
import type { Period, RatePerHbar, Tinybar } from "./units.ts";
import { periodDate, TINYBARS_PER_HBAR } from "./units.ts";

/**
 * The 0.0.800 reserve monitor's math (build plan Phase 2 task I; Sections 2.5 and 7.7).
 *
 * HIP-782: when 0.0.800's unreserved balance is below `rewardBalanceThreshold` (85M HBAR), R is scaled by
 * b(2 − b) with b = unreserved / 85M. b and the factor come from network-rate.ts (`balanceRatio`,
 * `reserveFactor`), so the monitor and the rate engine can never disagree on them.
 *
 * Everything here is integer tinybar and pure. Days are staking periods (UTC days).
 */

/** One day's reading: the period's /network/stake values, which are fixed for the whole period. */
export interface ReservePoint {
  period: Period;
  /** unreserved_staking_reward_balance: 0.0.800 balance minus pending (reserved) rewards. */
  unreserved: Tinybar;
  /** max_total_reward: the most the network pays out for one period (R × T in whole HBAR). */
  maxTotalReward?: Tinybar;
}

/**
 * Section 2.5, row "0.0.800 runway before rates fall", Figure B: "measured net drain of about 261k/day
 * from 2026-11-20 to 12-01". The base case uses this only until the archive holds two readings.
 */
export const PLAN_BASE_DRAIN_PER_DAY: Tinybar = 261_000n * TINYBARS_PER_HBAR;

/**
 * Section 2.5, same row, Figure A: "445k/day maximum payout, with no inflow". The stress case uses the
 * live `max_total_reward` instead whenever a reading carries it.
 */
export const PLAN_STRESS_DRAIN_PER_DAY: Tinybar = 445_000n * TINYBARS_PER_HBAR;

/** Default trailing window for the measured drain: M1 reads 0.0.800 for 7 days (Section 5, M1). */
export const DEFAULT_DRAIN_WINDOW_DAYS = 7;

/** A crossing further out than this is reported as "never" (also keeps periods in safe-integer range). */
export const MAX_PROJECTION_DAYS = 36_500;

/**
 * Section 2.5 resolution: "Base case: 50 days (about 2027-01-23). Stress case: 29 days (about 2027-01-03)."
 * - base: "the recent net trend": the measured net drain of the unreserved balance (trailing average);
 * - stress: "a gross worst case": the maximum payout per period with no inflow.
 */
export type ReserveScenario = "base" | "stress";

export type DrainSource = "measured" | "max-payout" | "plan";

export interface ReserveState {
  unreserved: Tinybar;
  threshold: Tinybar;
  /** unreserved − threshold; negative once below 85M. */
  headroom: Tinybar;
  /** b = clamp(unreserved / threshold, 0..1), 8 significant digits rounding down. */
  b: Dec;
  /** b(2 − b), the factor R is multiplied by. */
  factor: Dec;
  belowThreshold: boolean;
}

export function reserveState(
  unreserved: Tinybar,
  config: StakingConfig = DEFAULT_STAKING_CONFIG,
): ReserveState {
  const threshold = config.rewardBalanceThreshold;
  return {
    unreserved,
    threshold,
    headroom: unreserved - threshold,
    b: balanceRatio(unreserved, config),
    factor: reserveFactor(unreserved, config),
    belowThreshold: unreserved < threshold,
  };
}

function sorted(points: readonly ReservePoint[]): ReservePoint[] {
  const out = [...points].sort((a, b) => a.period - b.period);
  for (let i = 1; i < out.length; i++) {
    if (out[i]?.period === out[i - 1]?.period) throw new Error(`two readings for period ${out[i]?.period}`);
  }
  return out;
}

/**
 * Net fall of the unreserved balance per day over the trailing window, truncated toward zero: the first
 * and last readings within `windowDays` of the newest one, so a missing day does not skew the average.
 * Positive means falling (rewards earned exceed inflow). Null with fewer than two readings in the window.
 */
export function trailingDrainPerDay(
  points: readonly ReservePoint[],
  windowDays: number = DEFAULT_DRAIN_WINDOW_DAYS,
): Tinybar | null {
  if (!Number.isInteger(windowDays) || windowDays < 1) throw new RangeError(`bad window: ${windowDays}`);
  const ps = sorted(points);
  const last = ps.at(-1);
  if (last === undefined) return null;
  const first = ps.find((p) => p.period >= last.period - windowDays);
  if (first === undefined || first.period === last.period) return null;
  return (first.unreserved - last.unreserved) / BigInt(last.period - first.period);
}

export interface ScenarioDrain {
  scenario: ReserveScenario;
  drainPerDay: Tinybar;
  source: DrainSource;
}

/**
 * The drain each Section 2.5 scenario assumes, constant from the newest reading on.
 * - base: the trailing measured net drain; the plan's 261k/day until two readings exist.
 * - stress: the newest `max_total_reward` (445k/day in the plan), and never less than the base drain, so
 *   the stress date is never later than the base date.
 */
export function scenarioDrain(
  points: readonly ReservePoint[],
  scenario: ReserveScenario,
  windowDays: number = DEFAULT_DRAIN_WINDOW_DAYS,
): ScenarioDrain {
  const measured = trailingDrainPerDay(points, windowDays);
  const base: ScenarioDrain =
    measured === null
      ? { scenario: "base", drainPerDay: PLAN_BASE_DRAIN_PER_DAY, source: "plan" }
      : { scenario: "base", drainPerDay: measured, source: "measured" };
  if (scenario === "base") return base;
  const maxPayout = sorted(points).at(-1)?.maxTotalReward;
  const gross: ScenarioDrain =
    maxPayout === undefined
      ? { scenario: "stress", drainPerDay: PLAN_STRESS_DRAIN_PER_DAY, source: "plan" }
      : { scenario: "stress", drainPerDay: maxPayout, source: "max-payout" };
  return base.drainPerDay > gross.drainPerDay ? { ...base, scenario: "stress" } : gross;
}

export type CrossingStatus = "below" | "crossing" | "never";

export interface ThresholdCrossing {
  /** below: already under the threshold; crossing: projected; never: the balance is not falling (or > 100 years). */
  status: CrossingStatus;
  /** The UTC day during which the unreserved balance falls below the threshold. */
  crossingPeriod: Period | null;
  /** The first period whose /network/stake shows b < 1: the day after the crossing. */
  firstReducedPeriod: Period | null;
}

/**
 * Constant-drain crossing (Section 7.7 "constant-drain scenario"). The balance is `unreserved` at the start
 * of `fromPeriod` and falls by `drainPerDay` each day; it first drops below the threshold during day
 * fromPeriod + floor(headroom / drain). With the plan's own figures (97.91M, 445k and 261k from
 * 2026-12-05) this gives 2027-01-03 and 2027-01-23, the Section 2.5 dates.
 */
export function thresholdCrossing(
  fromPeriod: Period,
  unreserved: Tinybar,
  drainPerDay: Tinybar,
  threshold: Tinybar = DEFAULT_STAKING_CONFIG.rewardBalanceThreshold,
): ThresholdCrossing {
  if (unreserved < threshold) return { status: "below", crossingPeriod: null, firstReducedPeriod: null };
  if (drainPerDay <= 0n) return { status: "never", crossingPeriod: null, firstReducedPeriod: null };
  const days = (unreserved - threshold) / drainPerDay;
  if (days > BigInt(MAX_PROJECTION_DAYS))
    return { status: "never", crossingPeriod: null, firstReducedPeriod: null };
  const crossingPeriod = fromPeriod + Number(days);
  return { status: "crossing", crossingPeriod, firstReducedPeriod: crossingPeriod + 1 };
}

export interface ThresholdProjection extends ThresholdCrossing, ScenarioDrain {
  /** The newest reading the projection starts from. */
  fromPeriod: Period;
  unreserved: Tinybar;
  /** ISO date of crossingPeriod. */
  crossingDate: string | null;
  /** crossingPeriod − today (0 means today); null unless status is "crossing". */
  daysToThreshold: number | null;
}

export interface ProjectionOptions {
  windowDays?: number;
  /** The period days are counted from; defaults to the newest reading's period. */
  today?: Period;
  config?: StakingConfig;
}

/** The date the unreserved balance crosses 85M under one Section 2.5 scenario, from the readings so far. */
export function projectThresholdDate(
  points: readonly ReservePoint[],
  scenario: ReserveScenario,
  opts: ProjectionOptions = {},
): ThresholdProjection {
  const last = sorted(points).at(-1);
  if (last === undefined) throw new Error("no 0.0.800 readings");
  const config = opts.config ?? DEFAULT_STAKING_CONFIG;
  const drain = scenarioDrain(points, scenario, opts.windowDays);
  const crossing = thresholdCrossing(
    last.period,
    last.unreserved,
    drain.drainPerDay,
    config.rewardBalanceThreshold,
  );
  const today = opts.today ?? last.period;
  return {
    ...drain,
    ...crossing,
    fromPeriod: last.period,
    unreserved: last.unreserved,
    crossingDate: crossing.crossingPeriod === null ? null : periodDate(crossing.crossingPeriod),
    daysToThreshold: crossing.crossingPeriod === null ? null : crossing.crossingPeriod - today,
  };
}

export interface RatePoint {
  period: Period;
  unreserved: Tinybar;
  b: Dec;
  factor: Dec;
  /** networkRate with T held constant: only the reserve factor moves. */
  rate: RatePerHbar;
}

/**
 * Projected network rate R for `days` periods after `from`, the unreserved balance falling by `drainPerDay`
 * (floored at 0) and T held at `totalStakeRewardStart`. The drain stays constant after the crossing, so
 * this overstates the fall: in reality the payout, and so the drain, shrinks with R (Section 7.7).
 */
export function projectRates(
  from: { period: Period; unreserved: Tinybar },
  drainPerDay: Tinybar,
  totalStakeRewardStart: Tinybar,
  days: number,
  config: StakingConfig = DEFAULT_STAKING_CONFIG,
): RatePoint[] {
  if (!Number.isInteger(days) || days < 0) throw new RangeError(`bad horizon: ${days}`);
  const out: RatePoint[] = [];
  for (let d = 0; d <= days; d++) {
    const fallen = from.unreserved - BigInt(d) * drainPerDay;
    const unreserved = fallen < 0n ? 0n : fallen;
    out.push({
      period: from.period + d,
      unreserved,
      b: balanceRatio(unreserved, config),
      factor: reserveFactor(unreserved, config),
      rate: networkRate({ totalStakeRewardStart, unreservedBalance: unreserved }, config),
    });
  }
  return out;
}
