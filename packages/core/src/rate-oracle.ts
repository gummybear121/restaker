import { z } from "zod";
import type { StakingConfig } from "./config.ts";
import { DEFAULT_STAKING_CONFIG } from "./config.ts";
import type { Period, RatePerHbar, Tinybar } from "./units.ts";
import { mirrorTimestampSeconds, periodOf, wholeHbar } from "./units.ts";

/**
 * Rate-oracle reconstruction of past node rates (build plan Section 3.4, "History for back-tests" item 2;
 * the V13 fallback while Hgraph's node_stake is unverified). The public mirror cannot serve past
 * snapshots: /network/stake and /network/nodes ignore `timestamp` (checked on mainnet 2026-12-05).
 *
 * An account staked to node N that is paid on two consecutive days is an exact oracle: the payout made
 * in period q, after one in period q − 1, pays period q − 1 alone, and equals
 *   wholeHbar(balance at the start of q − 1) × rate_N(q − 1).
 * The division must be exact. A remainder means a wrong stake, a node change or a multi-period payout,
 * and the observation is rejected, never rounded. Verified on 0.0.10928850: its 2026-12-05 payout over
 * its whole HBAR at 2026-12-04 00:00 UTC is exactly 2401, node 20's published reward_rate_start.
 */
export const RewardsPageSchema = z.object({
  rewards: z.array(
    z.object({
      account_id: z.string(),
      amount: z.bigint().nonnegative(),
      timestamp: z.string(),
    }),
  ),
  links: z.object({ next: z.string().nullable() }),
});

export const BalancesPageSchema = z.object({
  timestamp: z.string().nullable(),
  balances: z.array(z.object({ account: z.string(), balance: z.bigint() })),
});

export interface RewardPayout {
  timestamp: string;
  amount: Tinybar;
}

/** A payout that pays exactly one period: the previous payout was in the period before it. */
export interface SinglePeriodPayout {
  /** The period whose reward this is. */
  period: Period;
  amount: Tinybar;
  timestamp: string;
}

export function singlePeriodPayouts(payouts: readonly RewardPayout[]): SinglePeriodPayout[] {
  const sorted = [...payouts].sort(
    (a, b) => mirrorTimestampSeconds(a.timestamp) - mirrorTimestampSeconds(b.timestamp),
  );
  const out: SinglePeriodPayout[] = [];
  for (let i = 1; i < sorted.length; i++) {
    const prev = sorted[i - 1];
    const cur = sorted[i];
    if (!prev || !cur) continue;
    const q = periodOf(mirrorTimestampSeconds(cur.timestamp));
    if (q - periodOf(mirrorTimestampSeconds(prev.timestamp)) !== 1) continue;
    out.push({ period: q - 1, amount: cur.amount, timestamp: cur.timestamp });
  }
  return out;
}

export type OracleResult =
  { ok: true; rate: RatePerHbar } | { ok: false; reason: "no-stake" | "not-exact" | "above-max-rate" };

/** rate = amount ÷ whole HBAR, only if exact and not above the network's maximum rate. */
export function rateFromPayout(
  amount: Tinybar,
  balanceAtPeriodStart: Tinybar,
  config: StakingConfig = DEFAULT_STAKING_CONFIG,
): OracleResult {
  const hbar = wholeHbar(balanceAtPeriodStart);
  if (hbar <= 0n) return { ok: false, reason: "no-stake" };
  if (amount % hbar !== 0n) return { ok: false, reason: "not-exact" };
  const rate = amount / hbar;
  if (rate > config.perHbarRewardRate) return { ok: false, reason: "above-max-rate" };
  return { ok: true, rate };
}

export interface OracleObservation {
  accountId: string;
  nodeId: number;
  period: Period;
  rate: RatePerHbar;
  stakeHbar: bigint;
  amount: Tinybar;
  payoutTimestamp: string;
}

export interface OracleRejection {
  period: Period;
  payoutTimestamp: string;
  reason: string;
}

/**
 * Observations for one oracle account. `nodeId` is the node it is staked to; periods before
 * `stakedSince` (the account's last staking change, if known) are rejected because the node may differ.
 */
export function oracleObservations(input: {
  accountId: string;
  nodeId: number;
  payouts: readonly RewardPayout[];
  /** Balance at 00:00 UTC of a period, tinybar; undefined when unknown. */
  balanceAtStart: (period: Period) => Tinybar | undefined;
  stakedSince?: Period;
  config?: StakingConfig;
}): { observations: OracleObservation[]; rejections: OracleRejection[] } {
  const observations: OracleObservation[] = [];
  const rejections: OracleRejection[] = [];
  for (const p of singlePeriodPayouts(input.payouts)) {
    const reject = (reason: string) =>
      rejections.push({ period: p.period, payoutTimestamp: p.timestamp, reason });
    if (input.stakedSince !== undefined && p.period < input.stakedSince) {
      reject(`before the account's last staking change (period ${input.stakedSince})`);
      continue;
    }
    const balance = input.balanceAtStart(p.period);
    if (balance === undefined) {
      reject("balance at period start unknown");
      continue;
    }
    const r = rateFromPayout(p.amount, balance, input.config);
    if (!r.ok) {
      reject(r.reason);
      continue;
    }
    observations.push({
      accountId: input.accountId,
      nodeId: input.nodeId,
      period: p.period,
      rate: r.rate,
      stakeHbar: wholeHbar(balance),
      amount: p.amount,
      payoutTimestamp: p.timestamp,
    });
  }
  return { observations: observations.sort((a, b) => a.period - b.period), rejections };
}

/**
 * Merges observations into one rate per (node, period). Two oracles that disagree on the same node and
 * period are both dropped and reported: an exact division can still hide a wrong node assumption.
 */
export function mergeOracleRates(observations: readonly OracleObservation[]): {
  rates: Map<number, Map<Period, RatePerHbar>>;
  conflicts: { nodeId: number; period: Period; rates: RatePerHbar[] }[];
} {
  const seen = new Map<string, Set<RatePerHbar>>();
  for (const o of observations) {
    const k = `${o.nodeId}:${o.period}`;
    const s = seen.get(k) ?? new Set<RatePerHbar>();
    s.add(o.rate);
    seen.set(k, s);
  }
  const rates = new Map<number, Map<Period, RatePerHbar>>();
  const conflicts: { nodeId: number; period: Period; rates: RatePerHbar[] }[] = [];
  for (const [k, s] of [...seen].sort()) {
    const [nodeId, period] = k.split(":").map(Number) as [number, number];
    if (s.size > 1) {
      conflicts.push({ nodeId, period, rates: [...s].sort((a, b) => (a < b ? -1 : 1)) });
      continue;
    }
    const m = rates.get(nodeId) ?? new Map<Period, RatePerHbar>();
    m.set(period, [...s][0] ?? 0n);
    rates.set(nodeId, m);
  }
  return { rates, conflicts };
}
