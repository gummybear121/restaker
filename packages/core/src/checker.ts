import type { StakingConfig } from "./config.ts";
import { DEFAULT_STAKING_CONFIG } from "./config.ts";
import type { Account } from "./mirror/schemas.ts";
import type { AllocatorParams, MoveVerdict } from "./move-economics.ts";
import { moveEconomics, moveVerdict, WF_V1_PARAMS } from "./move-economics.ts";
import { nodeRate, nodeRoom } from "./node-rate.ts";
import type { Snapshot } from "./snapshot.ts";
import { findNode } from "./snapshot.ts";
import type { Period, RatePerHbar, Tinybar } from "./units.ts";
import { mirrorTimestampSeconds, periodOf, wholeHbar } from "./units.ts";

/** Opportunity-scanner segments (build plan Section 5, Phase 2 task A). */
export type Segment =
  | "removed" // staked to a node_id that is not in today's snapshot: earns 0
  | "over-cap" // node's rewarded stake is above max_stake: diluted rate
  | "stale" // live node, but unpaid for more than 300 days: 365-day forfeit risk
  | "watch" // node fill ≥ 1 − β
  | "declined" // decline_reward is set
  | "not-node-staked" // not staked, or staked to an account
  | "fine";

export const STALE_DAYS = 300;

export interface CheckTarget {
  nodeId: number;
  accountId: string;
  description: string | null;
  /** Rewarded stake it can still take under the β buffer, tinybar. */
  room: Tinybar;
  /** stake_rewarded / max_stake in basis points. */
  fillBps: bigint;
}

export interface CheckResult {
  accountId: string;
  period: Period;
  segment: Segment;
  stakedNodeId: number | null;
  /** Node account ID of the staked node, when it is live. */
  nodeAccountId: string | undefined;
  stakeHbar: bigint;
  /** R used for every number: the latest published rate (conservative until V10). */
  networkRate: RatePerHbar;
  /** Rate the account's node pays this period, projected from today's stake. */
  currentRate: RatePerHbar;
  lossPerDay: Tinybar;
  lossPerYear: Tinybar;
  verdict: MoveVerdict;
  switchCost: Tinybar;
  breakevenDays: bigint | undefined;
  /** Days since stake_period_start (rewards last paid or stake last changed). */
  unpaidDays: number | undefined;
  /** Mirror pending_reward; on a removed node it is phantom and will never be paid. */
  pendingRewardPhantom: boolean;
  /** Eligible target nodes, least full first; empty when the stake fits nowhere (split needed). */
  targets: CheckTarget[];
}

/**
 * Read-only account check (task E6). Snapshot-only target eligibility: live, not the current node,
 * and room under β for the whole stake. The full wf-v1 filters (recent NODEUPDATE, age, volatility)
 * need archive history and are applied by the allocator.
 */
export function checkAccount(
  account: Account,
  snapshot: Snapshot,
  params: AllocatorParams = WF_V1_PARAMS,
  config: StakingConfig = DEFAULT_STAKING_CONFIG,
): CheckResult {
  const R = snapshot.previousRate;
  const stake = account.balance.balance;
  const stakeHbar = wholeHbar(stake);
  const nodeId = account.staked_node_id;
  const node = nodeId === null ? undefined : findNode(snapshot, nodeId);
  const unpaidDays = account.stake_period_start
    ? snapshot.period - periodOf(mirrorTimestampSeconds(account.stake_period_start))
    : undefined;

  let currentRate = 0n;
  if (node)
    currentRate = nodeRate(
      { networkRate: R, stakeRewardStart: node.stakeRewarded, maxStake: node.maxStake },
      config,
    );
  const earning = nodeId !== null && !account.decline_reward;
  const rateGap = earning && R > currentRate ? R - currentRate : 0n;

  let segment: Segment;
  if (nodeId === null) segment = "not-node-staked";
  else if (account.decline_reward) segment = "declined";
  else if (!node) segment = "removed";
  else if (node.stakeRewarded > node.maxStake) segment = "over-cap";
  else if (unpaidDays !== undefined && unpaidDays > STALE_DAYS) segment = "stale";
  else if (nodeRoom(node.stakeRewarded, node.maxStake, params.bufferBps) === 0n) segment = "watch";
  else segment = "fine";

  const targets: CheckTarget[] = snapshot.nodes
    .filter((n) => n.nodeId !== nodeId)
    .map((n) => ({
      nodeId: n.nodeId,
      accountId: n.accountId,
      description: n.description,
      room: nodeRoom(n.stakeRewarded, n.maxStake, params.bufferBps),
      fillBps: n.maxStake > 0n ? (n.stakeRewarded * 10_000n) / n.maxStake : 10_000n,
    }))
    .filter((t) => t.room >= stake)
    .sort((a, b) => (a.fillBps < b.fillBps ? -1 : a.fillBps > b.fillBps ? 1 : a.nodeId - b.nodeId));

  const econ = moveEconomics(stake, currentRate, R, params);
  return {
    accountId: account.account,
    period: snapshot.period,
    segment,
    stakedNodeId: nodeId,
    nodeAccountId: node?.accountId,
    stakeHbar,
    networkRate: R,
    currentRate,
    lossPerDay: stakeHbar * rateGap,
    lossPerYear: stakeHbar * rateGap * 365n,
    verdict: earning ? moveVerdict(R, currentRate, params) : "no-gain",
    switchCost: econ.forfeit,
    breakevenDays: econ.breakevenDays,
    unpaidDays,
    pendingRewardPhantom: segment === "removed" && account.pending_reward > 0n,
    targets,
  };
}
