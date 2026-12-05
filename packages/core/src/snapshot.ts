import { parseMirrorJson } from "./mirror/json.ts";
import { NetworkNodesPageSchema, NetworkStakeSchema } from "./mirror/schemas.ts";
import { impliedRewardedStakeHbar } from "./network-rate.ts";
import type { Period, RatePerHbar, Tinybar } from "./units.ts";
import { mirrorTimestampSeconds, periodOf } from "./units.ts";

/**
 * One node in a snapshot.
 *
 * Timing matters. The NODESTAKEUPDATE record written at the start of period D carries:
 *  - `rewardRateStart`: the rate the node paid for period D − 1 (the period that just ended);
 *  - `stakeRewarded`:   the node's rewarded stake at the start of period D.
 * So rate(D) = nodeRate(R(D), stakeRewarded in snapshot D), and it is published in snapshot D + 1.
 */
export interface NodeState {
  nodeId: number;
  accountId: string;
  description: string | null;
  stake: Tinybar;
  stakeRewarded: Tinybar;
  stakeNotRewarded: Tinybar;
  minStake: Tinybar;
  maxStake: Tinybar;
  /** Rate paid for the previous period (see interface doc). */
  rewardRateStart: RatePerHbar;
}

export interface Snapshot {
  /** The staking period this snapshot opens (UTC epoch day). */
  period: Period;
  /** R paid for the previous period (`max_staking_reward_rate_per_hbar`). */
  previousRate: RatePerHbar;
  /** T of the previous period in whole HBAR, recovered from max_total_reward / R. */
  previousRewardedStakeHbar: bigint | undefined;
  maxTotalReward: Tinybar;
  unreservedBalance: Tinybar;
  reservedRewards: Tinybar;
  stakeTotal: Tinybar;
  maxStakeRewarded: Tinybar;
  rewardBalanceThreshold: Tinybar;
  /** Σ stake_rewarded over live nodes at the start of this period. Removed nodes are not listed by the mirror. */
  liveRewardedStake: Tinybar;
  /** Live nodes, ascending node_id. */
  nodes: NodeState[];
}

export class SnapshotError extends Error {
  override name = "SnapshotError";
}

/**
 * Validates and normalises a raw snapshot: /network/stake plus every /network/nodes page, as text.
 * Throws SnapshotError if the pages disagree on the staking period, repeat a node_id,
 * or the last page still links to a next page.
 */
export function buildSnapshot(stakeText: string, nodePageTexts: readonly string[]): Snapshot {
  const stake = NetworkStakeSchema.parse(parseMirrorJson(stakeText));
  if (nodePageTexts.length === 0) throw new SnapshotError("no /network/nodes pages");
  const pages = nodePageTexts.map((t) => NetworkNodesPageSchema.parse(parseMirrorJson(t)));

  const lastNext = pages.at(-1)?.links.next;
  if (lastNext) throw new SnapshotError(`pagination incomplete: last page links to ${lastNext}`);

  const from = stake.staking_period.from;
  const seen = new Set<number>();
  const nodes: NodeState[] = [];
  for (const n of pages.flatMap((p) => p.nodes)) {
    if (seen.has(n.node_id)) throw new SnapshotError(`node_id ${n.node_id} appears twice`);
    seen.add(n.node_id);
    if (n.staking_period?.from !== from) {
      throw new SnapshotError(
        `node_id ${n.node_id} is for period ${n.staking_period?.from ?? "none"}, /network/stake for ${from}`,
      );
    }
    nodes.push({
      nodeId: n.node_id,
      accountId: n.node_account_id,
      description: n.description,
      stake: n.stake,
      stakeRewarded: n.stake_rewarded,
      stakeNotRewarded: n.stake_not_rewarded,
      minStake: n.min_stake,
      maxStake: n.max_stake,
      rewardRateStart: n.reward_rate_start,
    });
  }
  nodes.sort((a, b) => a.nodeId - b.nodeId);

  return {
    period: periodOf(mirrorTimestampSeconds(from)),
    previousRate: stake.max_staking_reward_rate_per_hbar,
    previousRewardedStakeHbar: impliedRewardedStakeHbar(
      stake.max_total_reward,
      stake.max_staking_reward_rate_per_hbar,
    ),
    maxTotalReward: stake.max_total_reward,
    unreservedBalance: stake.unreserved_staking_reward_balance,
    reservedRewards: stake.reserved_staking_rewards,
    stakeTotal: stake.stake_total,
    maxStakeRewarded: stake.max_stake_rewarded,
    rewardBalanceThreshold: stake.reward_balance_threshold,
    liveRewardedStake: nodes.reduce((s, n) => s + n.stakeRewarded, 0n),
    nodes,
  };
}

/** The node with this node_id, or undefined if it is not live in the snapshot (removed). */
export function findNode(snapshot: Snapshot, nodeId: number): NodeState | undefined {
  return snapshot.nodes.find((n) => n.nodeId === nodeId);
}
