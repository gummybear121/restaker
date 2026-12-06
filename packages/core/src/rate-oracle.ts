import { z } from "zod";
import type { StakingConfig } from "./config.ts";
import { DEFAULT_STAKING_CONFIG } from "./config.ts";
import type { Account } from "./mirror/schemas.ts";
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
 *
 * Exactness does not prove the node. Today's staked_node_id says nothing about the past, and the
 * mirror's CRYPTOUPDATEACCOUNT search misses updates (see oracleObservations), so the node is read from
 * the account's own history at both ends of the period. Found 2026-12-06: 0.0.1892873, on node 4 now,
 * was on node 1 until 2026-08-31 and divided exactly at node 1's rates (3680 for period 20464).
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

/**
 * An account as it stood at 00:00 UTC of a period: GET /api/v1/accounts/{id}?timestamp=lte:<start>.
 * The mirror serves staking fields from the account's history, and the same balance /balances serves
 * for that instant (checked on mainnet 2026-12-06 for 0.0.10928850 and 0.0.1892873).
 */
export interface AccountAtStart {
  balance: Tinybar;
  stakedNodeId: number | null;
  declineReward: boolean;
  /** The mirror's stake_period_start, as a period; null when the account has none. */
  stakePeriodStart: Period | null;
}

export function accountAtStart(account: Account): AccountAtStart {
  return {
    balance: account.balance.balance,
    stakedNodeId: account.staked_node_id,
    declineReward: account.decline_reward,
    stakePeriodStart:
      account.stake_period_start === null
        ? null
        : periodOf(mirrorTimestampSeconds(account.stake_period_start)),
  };
}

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
 * Why the account at the start of `period` cannot back an oracle for `nodeId`, or undefined if it can.
 */
function stakingMismatch(at: AccountAtStart, nodeId: number, period: Period): string | undefined {
  if (at.stakedNodeId !== nodeId) {
    const was = at.stakedNodeId === null ? "not staked to a node" : `staked to node ${at.stakedNodeId}`;
    return `${was} at the start of period ${period}, not node ${nodeId}`;
  }
  if (at.declineReward) return `declined rewards at the start of period ${period}`;
  return undefined;
}

/**
 * Observations of node `nodeId` from one account. The payout made in period p + 1 that pays period p
 * alone is used only if the account's history shows, at 00:00 UTC of both p and p + 1:
 *   - staked to `nodeId` and not declining rewards. A node change during p restarts the account's
 *     stake period, so p earns nothing and no single-period payout follows; a change in p + 1 before
 *     the payout pays p at the old node, which the p + 1 reading still shows;
 *   - at p + 1, stake_period_start = p − 1: the network itself last rewarded it in p, so the next
 *     payout covers p alone (not inferred only from payout timestamps).
 * Then rate = payout ÷ wholeHbar(balance at the start of p), exact and not above the maximum.
 *
 * Why not the last CRYPTOUPDATEACCOUNT: the mirror's `account.id` search covers payers and transfers
 * only, so an update paid by another account without a reward transfer is invisible, and the search
 * returns empty pages with a `next` link that a `limit=1` read stops at (2026-12-06, 0.0.1892873).
 */
export function oracleObservations(input: {
  accountId: string;
  nodeId: number;
  payouts: readonly RewardPayout[];
  /** The account at 00:00 UTC of a period; undefined when unknown or not read. */
  accountAtStart: (period: Period) => AccountAtStart | undefined;
  config?: StakingConfig;
}): { observations: OracleObservation[]; rejections: OracleRejection[] } {
  const observations: OracleObservation[] = [];
  const rejections: OracleRejection[] = [];
  for (const p of singlePeriodPayouts(input.payouts)) {
    const reject = (reason: string) =>
      rejections.push({ period: p.period, payoutTimestamp: p.timestamp, reason });
    const start = input.accountAtStart(p.period);
    if (start === undefined) {
      reject(`account at the start of period ${p.period} unknown`);
      continue;
    }
    const before = stakingMismatch(start, input.nodeId, p.period);
    if (before !== undefined) {
      reject(before);
      continue;
    }
    const end = input.accountAtStart(p.period + 1);
    if (end === undefined) {
      reject(`account at the start of period ${p.period + 1} unknown`);
      continue;
    }
    const after = stakingMismatch(end, input.nodeId, p.period + 1);
    if (after !== undefined) {
      reject(after);
      continue;
    }
    if (end.stakePeriodStart !== p.period - 1) {
      reject(
        `not a single-period payout: stake_period_start at the start of period ${p.period + 1} is ` +
          `${end.stakePeriodStart ?? "none"}, not ${p.period - 1}`,
      );
      continue;
    }
    const balance = start.balance;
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
 * period are both dropped and reported: they mean a rule above is still missing something.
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
