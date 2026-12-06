/**
 * V14: pure comparison of what a local network with short staking periods publishes against the
 * engine in @restaker/core (nodeRate, networkRate via checkPublishedRate, accountReward).
 * I/O-free; main.ts feeds it mirror responses and transaction records.
 */
import {
  NetworkStakeSchema,
  type Period,
  type RatePerHbar,
  type Snapshot,
  type StakingConfig,
  type Tinybar,
  accountReward,
  buildSnapshot,
  checkPublishedRate,
  findNode,
  mirrorTimestampSeconds,
  nodeRate,
  parseMirrorJson,
  rewardedPeriods,
  wholeHbar,
} from "@restaker/core";

/**
 * The staking period of a consensus time. Services uses the epoch day when periodMins is 1440 and
 * epochSecond / (60 × periodMins) otherwise; both are this formula.
 */
export function shortPeriodOf(unixSeconds: number, periodMins: number): Period {
  if (!Number.isInteger(periodMins) || periodMins < 1) throw new RangeError(`bad periodMins ${periodMins}`);
  return Math.floor(unixSeconds / (60 * periodMins));
}

/** buildSnapshot, with the period numbered in short periods instead of UTC days. */
export function buildShortSnapshot(
  stakeText: string,
  nodePageTexts: readonly string[],
  periodMins: number,
): Snapshot {
  const snapshot = buildSnapshot(stakeText, nodePageTexts);
  const stake = NetworkStakeSchema.parse(parseMirrorJson(stakeText));
  return {
    ...snapshot,
    period: shortPeriodOf(mirrorTimestampSeconds(stake.staking_period.from), periodMins),
  };
}

export interface NodeRateCheck {
  /** The period whose rate is checked. */
  period: Period;
  nodeId: number;
  /** R(period), as published in the next snapshot. */
  networkRate: RatePerHbar;
  stakeRewardStart: Tinybar;
  maxStake: Tinybar;
  /** stakeRewardStart > maxStake: the node's rate is diluted. */
  capped: boolean;
  predicted: RatePerHbar;
  observed: RatePerHbar;
  ok: boolean;
}

/**
 * rate(D) = nodeRate(R(D), stake_rewarded and max_stake in snapshot D), published as
 * reward_rate_start in snapshot D + 1 (see NodeState in @restaker/core).
 */
export function checkNodeRates(
  day: Snapshot,
  next: Snapshot,
  nodeIds: readonly number[],
  config: StakingConfig,
): NodeRateCheck[] {
  if (next.period !== day.period + 1) {
    throw new Error(`snapshots for periods ${day.period} and ${next.period} are not consecutive`);
  }
  return nodeIds.map((nodeId) => {
    const d = findNode(day, nodeId);
    const n = findNode(next, nodeId);
    if (!d || !n) throw new Error(`node ${nodeId} missing in period ${d ? next.period : day.period}`);
    const predicted = nodeRate(
      { networkRate: next.previousRate, stakeRewardStart: d.stakeRewarded, maxStake: d.maxStake },
      config,
    );
    return {
      period: day.period,
      nodeId,
      networkRate: next.previousRate,
      stakeRewardStart: d.stakeRewarded,
      maxStake: d.maxStake,
      capped: d.stakeRewarded > d.maxStake,
      predicted,
      observed: n.rewardRateStart,
      ok: predicted === n.rewardRateStart,
    };
  });
}

export interface NetworkRateCheck {
  period: Period;
  published: RatePerHbar;
  computedMin: RatePerHbar;
  computedMax: RatePerHbar;
  /** The check is exact only when b = 1 for certain (0.0.800 above its threshold). */
  exact: boolean;
  ok: boolean;
}

/** R(period) recomputed by networkRate from T and the reserve published in the next snapshot. */
export function checkNetworkRate(next: Snapshot, config: StakingConfig): NetworkRateCheck {
  const c = checkPublishedRate(next, config);
  return { ...c, ok: c.ok && c.exact && c.computedMin === c.computedMax };
}

/** Published node rates: key `${nodeId}:${period}` → reward_rate_start of snapshot period + 1. */
export type RateTable = ReadonlyMap<string, RatePerHbar>;

export function rateTable(snapshots: readonly Snapshot[]): RateTable {
  const out = new Map<string, RatePerHbar>();
  for (const s of snapshots)
    for (const n of s.nodes) out.set(`${n.nodeId}:${s.period - 1}`, n.rewardRateStart);
  return out;
}

export interface PayoutObservation {
  accountId: string;
  /** The node the account was staked to over the rewarded span. */
  nodeId: number;
  transactionId: string;
  /** Period of the triggering transaction's consensus time. */
  triggerPeriod: Period;
  /** stakePeriodStart read from AccountInfo just before the trigger, as a period. */
  stakePeriodStart: Period;
  /** balance + stakedToMe just before the trigger, tinybar. */
  totalStake: Tinybar;
  /** Stake at the start of the first rewarded period, when the balance changed in that period. */
  stakeAtStartOfLastRewardedPeriod?: Tinybar;
  /** Set when this payout is the first after a staking switch made in this period. */
  switchPeriod?: Period;
  /** paidStakingRewards for the account in the trigger record, tinybar. */
  observed: Tinybar;
}

export interface PayoutCheck extends PayoutObservation {
  first?: Period;
  last?: Period;
  predicted: Tinybar;
  /** Periods in the span with no published rate: the payout cannot be checked. */
  missingRates: Period[];
  /** After a switch: what the switch period would have paid on the old rate had it counted. */
  forfeited?: Tinybar;
  ok: boolean;
}

/** accountReward over the published rates, compared with the reward the network actually paid. */
export function checkPayout(
  obs: PayoutObservation,
  rates: RateTable,
  config: StakingConfig,
  previousNodeId?: number,
): PayoutCheck {
  const span = rewardedPeriods(obs.stakePeriodStart, obs.triggerPeriod, config.numStoredPeriods);
  const missingRates: Period[] = [];
  const rateFor = (p: Period): RatePerHbar => {
    const r = rates.get(`${obs.nodeId}:${p}`);
    if (r === undefined) {
      missingRates.push(p);
      return 0n;
    }
    return r;
  };
  const predicted = accountReward(
    {
      currentPeriod: obs.triggerPeriod,
      stakePeriodStart: obs.stakePeriodStart,
      totalStake: obs.totalStake,
      ...(obs.stakeAtStartOfLastRewardedPeriod !== undefined
        ? { stakeAtStartOfLastRewardedPeriod: obs.stakeAtStartOfLastRewardedPeriod }
        : {}),
      rateFor,
    },
    config,
  );
  let forfeited: Tinybar | undefined;
  if (obs.switchPeriod !== undefined && previousNodeId !== undefined) {
    const r = rates.get(`${previousNodeId}:${obs.switchPeriod}`);
    if (r !== undefined) forfeited = wholeHbar(obs.totalStake) * r;
  }
  const switchOk = obs.switchPeriod === undefined || obs.stakePeriodStart === obs.switchPeriod;
  return {
    ...obs,
    ...(span ? { first: span.first, last: span.last } : {}),
    predicted,
    missingRates,
    ...(forfeited !== undefined ? { forfeited } : {}),
    ok: missingRates.length === 0 && switchOk && predicted === obs.observed,
  };
}

/** Longest run of consecutive periods in a list (order and duplicates ignored). */
export function longestConsecutiveRun(periods: readonly Period[]): number {
  const sorted = [...new Set(periods)].sort((a, b) => a - b);
  let best = 0;
  let run = 0;
  for (let i = 0; i < sorted.length; i++) {
    const cur = sorted[i] ?? 0;
    run = i > 0 && cur === (sorted[i - 1] ?? 0) + 1 ? run + 1 : 1;
    if (run > best) best = run;
  }
  return best;
}

export interface V14Verdict {
  pass: boolean;
  consecutivePeriods: number;
  cappedChecks: number;
  uncappedChecks: number;
  payoutChecks: number;
  forfeitChecks: number;
  failures: string[];
}

/**
 * The V14 pass rule: capped and uncapped rates, the switch-period forfeit and payouts match the
 * engine exactly over 30+ short periods.
 */
export function v14Verdict(
  nodeChecks: readonly NodeRateCheck[],
  networkChecks: readonly NetworkRateCheck[],
  payouts: readonly PayoutCheck[],
  minPeriods = 30,
): V14Verdict {
  const failures: string[] = [];
  for (const c of nodeChecks)
    if (!c.ok)
      failures.push(`node ${c.nodeId} period ${c.period}: predicted ${c.predicted}, observed ${c.observed}`);
  for (const c of networkChecks)
    if (!c.ok)
      failures.push(
        `R period ${c.period}: published ${c.published}, computed ${c.computedMin}..${c.computedMax}${c.exact ? "" : " (not exact)"}`,
      );
  for (const p of payouts)
    if (!p.ok)
      failures.push(
        `payout ${p.transactionId} to ${p.accountId}: predicted ${p.predicted}, observed ${p.observed}` +
          (p.missingRates.length ? `, missing rates for ${p.missingRates.join(",")}` : ""),
      );
  const consecutivePeriods = longestConsecutiveRun(nodeChecks.map((c) => c.period));
  const cappedChecks = nodeChecks.filter((c) => c.capped && c.predicted > 0n).length;
  const uncappedChecks = nodeChecks.filter((c) => !c.capped && c.predicted > 0n).length;
  // A forfeit is shown by a payout whose span starts right after the switch period and whose
  // old node paid something for that period (so leaving it out changes the amount).
  const forfeitChecks = payouts.filter(
    (p) => p.switchPeriod !== undefined && p.first === p.switchPeriod + 1 && p.ok && (p.forfeited ?? 0n) > 0n,
  ).length;
  if (consecutivePeriods < minPeriods)
    failures.push(`only ${consecutivePeriods} consecutive periods checked, need ${minPeriods}`);
  if (cappedChecks === 0) failures.push("no capped rate observed");
  if (uncappedChecks === 0) failures.push("no uncapped rate observed");
  if (payouts.length === 0) failures.push("no payout observed");
  if (forfeitChecks === 0) failures.push("no switch-period forfeit observed");
  return {
    pass: failures.length === 0,
    consecutivePeriods,
    cappedChecks,
    uncappedChecks,
    payoutChecks: payouts.length,
    forfeitChecks,
    failures,
  };
}
