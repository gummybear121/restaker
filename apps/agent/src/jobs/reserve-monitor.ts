import type {
  Period,
  RatePerHbar,
  RatePoint,
  ReservePoint,
  StakingConfig,
  ThresholdProjection,
  Tinybar,
} from "@restaker/core";
import {
  AccountSchema,
  DEFAULT_DRAIN_WINDOW_DAYS,
  DEFAULT_STAKING_CONFIG,
  formatDec,
  formatHbar,
  impliedRewardedStakeHbar,
  mirrorTimestampSeconds,
  NetworkStakeSchema,
  parseMirrorJson,
  periodOf,
  projectRates,
  projectThresholdDate,
  reserveState,
  TINYBARS_PER_HBAR,
  trailingDrainPerDay,
} from "@restaker/core";
import type { FileArchive } from "../archive/file-archive.ts";
import { M1_ACCOUNT_FILE, M1_STAKE_FILE } from "./reserve.ts";

/**
 * Reserve monitor (build plan Phase 2 task I; `reserve-monitor` at 00:30 UTC in Section 4.5): today's b,
 * the trailing drain, and the date 0.0.800's unreserved balance crosses 85M under the Section 2.5 base and
 * stress scenarios. Read-only over the archive; the readings come from what the snapshot job and M1
 * (jobs/reserve.ts) archived.
 */

/** The snapshot's /network/stake file; its values are fixed for the period, so it equals the M1 copy. */
export const STAKE_FILE = "network-stake.json";

export interface ArchivedReserveReading extends ReservePoint {
  maxTotalReward: Tinybar;
  reserved: Tinybar;
  /** Published max_staking_reward_rate_per_hbar. */
  rate: RatePerHbar;
  /** The archive file the values came from. */
  stakeFile: string;
  /** 0.0.800 balance from the 00:30 M1 reading, when archived. */
  balance: Tinybar | null;
  balanceAt: string | null;
}

export interface ReserveMonitorOptions {
  now?: Date;
  /** Alert when a scenario's projected crossing is this many days away or fewer. */
  alertWithinDays?: number;
  windowDays?: number;
  /** Days of projected R per scenario. */
  horizonDays?: number;
  config?: StakingConfig;
}

export const DEFAULT_RESERVE_ALERT_DAYS = 14;
export const DEFAULT_RATE_HORIZON_DAYS = 90;

export interface ReserveMonitorResult {
  today: Period;
  latestPeriod: Period;
  /** The newest reading is not for today. */
  stale: boolean;
  threshold: Tinybar;
  unreserved: Tinybar;
  reserved: Tinybar;
  balance: Tinybar | null;
  /** b and b(2 − b) as exact decimal text. */
  b: string;
  factor: string;
  publishedRate: RatePerHbar;
  windowDays: number;
  /** Trailing net fall of the unreserved balance per day; null before two readings. */
  drainPerDay: Tinybar | null;
  /** Trailing net fall of the 0.0.800 balance per day, from M1 readings only; null before two. */
  balanceDrainPerDay: Tinybar | null;
  projections: { base: ThresholdProjection; stress: ThresholdProjection };
  /** Projected R per scenario, T held at today's; empty when the published rate is 0. */
  rates: { base: RatePoint[]; stress: RatePoint[] };
  alert: boolean;
  reasons: string[];
  readings: ArchivedReserveReading[];
  /** Archived files that could not be used (wrong period, bad JSON). Not an alert by itself. */
  problems: string[];
}

function hasFile(archive: FileArchive, period: Period, name: string): boolean {
  return archive.manifest(period).files.some((f) => f.file === name);
}

/** Reads one period's reserve values; returns a problem string instead when the files are unusable. */
export function readReserveReading(archive: FileArchive, period: Period): ArchivedReserveReading | string {
  const stakeFile = [STAKE_FILE, M1_STAKE_FILE].find((f) => hasFile(archive, period, f));
  if (stakeFile === undefined) return `pd-${period}: no /network/stake file`;
  try {
    const stake = NetworkStakeSchema.parse(parseMirrorJson(archive.readFile(period, stakeFile)));
    const stakePeriod = periodOf(mirrorTimestampSeconds(stake.staking_period.from));
    if (stakePeriod !== period) return `pd-${period}: ${stakeFile} is for period ${stakePeriod}`;
    let balance: Tinybar | null = null;
    let balanceAt: string | null = null;
    if (hasFile(archive, period, M1_ACCOUNT_FILE)) {
      const account = AccountSchema.parse(parseMirrorJson(archive.readFile(period, M1_ACCOUNT_FILE)));
      balance = account.balance.balance;
      balanceAt = account.balance.timestamp;
    }
    return {
      period,
      unreserved: stake.unreserved_staking_reward_balance,
      maxTotalReward: stake.max_total_reward,
      reserved: stake.reserved_staking_rewards,
      rate: stake.max_staking_reward_rate_per_hbar,
      stakeFile,
      balance,
      balanceAt,
    };
  } catch (err) {
    return `pd-${period}: ${String(err)}`;
  }
}

export function runReserveMonitor(
  archive: FileArchive,
  opts: ReserveMonitorOptions = {},
): ReserveMonitorResult {
  const now = opts.now ?? new Date();
  const config = opts.config ?? DEFAULT_STAKING_CONFIG;
  const windowDays = opts.windowDays ?? DEFAULT_DRAIN_WINDOW_DAYS;
  const alertWithinDays = opts.alertWithinDays ?? DEFAULT_RESERVE_ALERT_DAYS;
  const horizonDays = opts.horizonDays ?? DEFAULT_RATE_HORIZON_DAYS;
  const today = periodOf(now.getTime() / 1000);

  const readings: ArchivedReserveReading[] = [];
  const problems: string[] = [];
  for (const period of archive.periods().filter((p) => p <= today)) {
    const r = readReserveReading(archive, period);
    if (typeof r === "string") problems.push(r);
    else readings.push(r);
  }
  const latest = readings.at(-1);
  if (latest === undefined) throw new Error("no archived 0.0.800 readings");

  const state = reserveState(latest.unreserved, config);
  const popts = { windowDays, today, config };
  const projections = {
    base: projectThresholdDate(readings, "base", popts),
    stress: projectThresholdDate(readings, "stress", popts),
  };
  const tHbar = impliedRewardedStakeHbar(latest.maxTotalReward, latest.rate);
  const path = (p: ThresholdProjection): RatePoint[] =>
    tHbar === undefined
      ? []
      : projectRates(latest, p.drainPerDay, tHbar * TINYBARS_PER_HBAR, horizonDays, config);
  const m1 = readings.flatMap((r) =>
    r.balance === null ? [] : [{ period: r.period, unreserved: r.balance }],
  );

  const reasons: string[] = [];
  if (state.belowThreshold) {
    reasons.push(
      `0.0.800 unreserved ${formatHbar(latest.unreserved)} HBAR is below ${formatHbar(state.threshold)}: ` +
        `b = ${formatDec(state.b)}, R × ${formatDec(state.factor)}`,
    );
  }
  for (const p of [projections.base, projections.stress]) {
    if (p.daysToThreshold !== null && p.daysToThreshold <= alertWithinDays) {
      reasons.push(
        `${p.scenario}: unreserved projected below ${formatHbar(state.threshold)} HBAR on ${p.crossingDate} ` +
          `(${p.daysToThreshold} days; drain ${formatHbar(p.drainPerDay)} HBAR/day, ${p.source})`,
      );
    }
  }

  return {
    today,
    latestPeriod: latest.period,
    stale: latest.period !== today,
    threshold: state.threshold,
    unreserved: latest.unreserved,
    reserved: latest.reserved,
    balance: latest.balance,
    b: formatDec(state.b),
    factor: formatDec(state.factor),
    publishedRate: latest.rate,
    windowDays,
    drainPerDay: trailingDrainPerDay(readings, windowDays),
    balanceDrainPerDay: trailingDrainPerDay(m1, windowDays),
    projections,
    rates: { base: path(projections.base), stress: path(projections.stress) },
    alert: reasons.length > 0,
    reasons,
    readings,
    problems,
  };
}
