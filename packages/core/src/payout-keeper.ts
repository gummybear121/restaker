import { rewardedPeriods } from "./account-reward.ts";
import { STALE_DAYS } from "./checker.ts";
import type { StakingConfig } from "./config.ts";
import { DEFAULT_STAKING_CONFIG } from "./config.ts";
import type { Account } from "./mirror/schemas.ts";
import type { Period, Tinybar } from "./units.ts";
import { mirrorTimestampSeconds, periodOf } from "./units.ts";

/**
 * Payout-keeper decisions (build plan Section 5, Phase 2 task E). Pure: it says which accounts need a
 * payout trigger and why; sending the trigger (method from V7) and recording its cost happen elsewhere.
 *
 * A trigger during period P pays periods stakePeriodStart + 1 … P − 1 and leaves the mirror
 * stake_period_start at P − 1, so every period up to stake_period_start is already paid or forfeited.
 */

/** The payout_reason enum (payout_triggers.reason, ledger payout_trigger.reason). */
export type PayoutReason = "pre_assessment" | "stale_365";

export interface KeeperClient {
  accountId: string;
  /** clients.tier. Only paid clients get pre-assessment triggers. */
  tier: "free" | "paid";
  /** Latest mirror account state. */
  account: Account;
  /** Last period the next fee assessment covers (fee_assessments.pd_to); paid clients only. */
  assessmentPdTo?: Period;
}

export interface PayoutKeeperInput {
  /** The period the keeper runs in (the trigger lands in it). */
  period: Period;
  clients: readonly KeeperClient[];
  /** node_ids in the latest snapshot. A removed node's pending reward is forfeited, so a trigger pays 0. */
  liveNodeIds: ReadonlySet<number>;
  /** Accounts already triggered in this period whose mirror state may not show it yet. */
  triggeredThisPeriod?: ReadonlySet<string>;
}

export interface PayoutTrigger {
  accountId: string;
  /** Recorded in payout_triggers.reason and the ledger message: the first entry of `reasons`. */
  reason: PayoutReason;
  /** Every reason that applies; one trigger serves them all. */
  reasons: PayoutReason[];
  /** The period the trigger must land in. */
  period: Period;
  /** Period of the mirror stake_period_start. */
  stakePeriodStart: Period;
  /** Periods the trigger pays (365-day clamp applied). */
  pays: { first: Period; last: Period };
  /**
   * First period in which a trigger would lose periods to the 365-day limit: a trigger in P pays at
   * most P − 365 … P − 1, so start + 1 is dropped from P = start + 367 on.
   */
  forfeitStartsPeriod: Period;
  /** Mirror pending_reward at the time of the state, tinybar (informational). */
  pendingReward: Tinybar;
}

export type KeeperSkipReason =
  | "already-triggered"
  | "account-deleted"
  | "declined"
  | "not-node-staked"
  | "removed-node"
  | "nothing-to-pay";

export interface KeeperSkip {
  accountId: string;
  /** The reasons that applied but could not be served. */
  reasons: PayoutReason[];
  skip: KeeperSkipReason;
}

export interface PayoutKeeperResult {
  triggers: PayoutTrigger[];
  skipped: KeeperSkip[];
}

/** Period of the mirror stake_period_start; undefined when it is not set. */
export function stakePeriodStartOf(account: Account): Period | undefined {
  const ts = account.stake_period_start;
  return ts === null ? undefined : periodOf(mirrorTimestampSeconds(ts));
}

/**
 * Reasons that apply to one client in `period`:
 * - pre_assessment: a paid client whose assessment ends at pdTo, once pdTo is over (period > pdTo),
 *   while stake_period_start < pdTo, so the reward up to pdTo is realised before it is assessed;
 * - stale_365: every client whose stake_period_start is more than STALE_DAYS (300) periods old.
 */
export function payoutReasons(client: KeeperClient, period: Period): PayoutReason[] {
  const start = stakePeriodStartOf(client.account);
  if (start === undefined) return [];
  const reasons: PayoutReason[] = [];
  const pdTo = client.assessmentPdTo;
  if (client.tier === "paid" && pdTo !== undefined && period > pdTo && start < pdTo)
    reasons.push("pre_assessment");
  if (period - start > STALE_DAYS) reasons.push("stale_365");
  return reasons;
}

/** Decides the payout triggers for one keeper run. Output follows input order. */
export function planPayoutTriggers(
  input: PayoutKeeperInput,
  config: StakingConfig = DEFAULT_STAKING_CONFIG,
): PayoutKeeperResult {
  const triggers: PayoutTrigger[] = [];
  const skipped: KeeperSkip[] = [];
  for (const client of input.clients) {
    const start = stakePeriodStartOf(client.account);
    const reasons = payoutReasons(client, input.period);
    const [reason] = reasons;
    if (reason === undefined || start === undefined) continue;
    const a = client.account;
    const skip = (s: KeeperSkipReason) => skipped.push({ accountId: client.accountId, reasons, skip: s });

    if (input.triggeredThisPeriod?.has(client.accountId)) skip("already-triggered");
    else if (a.deleted) skip("account-deleted");
    else if (a.decline_reward) skip("declined");
    else if (a.staked_node_id === null) skip("not-node-staked");
    else if (!input.liveNodeIds.has(a.staked_node_id)) skip("removed-node");
    else {
      const pays = rewardedPeriods(start, input.period, config.numStoredPeriods);
      if (!pays) skip("nothing-to-pay");
      else
        triggers.push({
          accountId: client.accountId,
          reason,
          reasons,
          period: input.period,
          stakePeriodStart: start,
          pays,
          forfeitStartsPeriod: start + config.numStoredPeriods + 2,
          pendingReward: a.pending_reward,
        });
    }
  }
  return { triggers, skipped };
}
