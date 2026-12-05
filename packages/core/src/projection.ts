import type { StakingConfig } from "./config.ts";
import { DEFAULT_STAKING_CONFIG } from "./config.ts";
import { nodeRate } from "./node-rate.ts";
import type { NodeState } from "./snapshot.ts";
import type { RatePerHbar, Tinybar } from "./units.ts";

export interface StakeMove {
  /** Source node_id; a node_id absent from the snapshot is a removed node. */
  from: number;
  to: number;
  stake: Tinybar;
}

export interface NodeProjection {
  nodeId: number;
  stakeRewarded: Tinybar;
  maxStake: Tinybar;
  rate: RatePerHbar;
}

/**
 * Rewarded stake and rate per live node after `moves`, for the period in which the moved stake
 * is first counted (D+1 for moves made on D). Moving between live nodes leaves T and R unchanged;
 * moving off a removed node may lower R if that stake was not already in T (V10), so R is an input.
 * Throws if a move targets a node that is not live or takes more stake off a node than it has.
 */
export function projectAfterMoves(
  nodes: readonly Pick<NodeState, "nodeId" | "stakeRewarded" | "maxStake">[],
  moves: readonly StakeMove[],
  networkRate: RatePerHbar,
  config: StakingConfig = DEFAULT_STAKING_CONFIG,
): Map<number, NodeProjection> {
  const stake = new Map(nodes.map((n) => [n.nodeId, n.stakeRewarded]));
  for (const m of moves) {
    if (m.stake < 0n) throw new RangeError("negative move");
    const to = stake.get(m.to);
    if (to === undefined) throw new Error(`target node_id ${m.to} is not live`);
    const from = stake.get(m.from);
    if (from !== undefined) {
      if (from < m.stake) throw new Error(`node_id ${m.from} has less rewarded stake than moved off it`);
      stake.set(m.from, from - m.stake);
    }
    stake.set(m.to, (stake.get(m.to) ?? 0n) + m.stake);
  }
  const out = new Map<number, NodeProjection>();
  for (const n of nodes) {
    const s = stake.get(n.nodeId) ?? 0n;
    out.set(n.nodeId, {
      nodeId: n.nodeId,
      stakeRewarded: s,
      maxStake: n.maxStake,
      rate: nodeRate({ networkRate, stakeRewardStart: s, maxStake: n.maxStake }, config),
    });
  }
  return out;
}
