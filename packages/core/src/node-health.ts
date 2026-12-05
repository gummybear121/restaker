import type { StakingConfig } from "./config.ts";
import { DEFAULT_STAKING_CONFIG } from "./config.ts";
import type { AllocatorParams } from "./move-economics.ts";
import { WF_V1_PARAMS } from "./move-economics.ts";
import { nodeRate, nodeRoom } from "./node-rate.ts";
import type { Snapshot } from "./snapshot.ts";
import type { Period, RatePerHbar, Tinybar } from "./units.ts";

/**
 * The public node-health page (build plan Phase 3 task A1): every live node with its projected rate,
 * rewarded stake, fill and room. The same for everyone (Section 3.8, "free general notice").
 */
export type NodeFlag =
  /** Rewarded stake above max_stake: every staker on it earns a diluted rate. */
  | "over-cap"
  /** No room left under max_stake × (1 − β): a new staker could push it over. */
  | "near-cap";

export interface NodeHealthRow {
  nodeId: number;
  accountId: string;
  description: string | null;
  stakeRewarded: Tinybar;
  maxStake: Tinybar;
  /** The rate the node pays this period, from R and its rewarded stake at the period start. */
  rate: RatePerHbar;
  /** stake_rewarded / max_stake, basis points. */
  fillBps: bigint;
  /** Rewarded stake it can still take under the β buffer. */
  room: Tinybar;
  flags: NodeFlag[];
}

export interface NodeHealth {
  period: Period;
  /** R used for every rate: the latest published one (conservative until V10). */
  networkRate: RatePerHbar;
  rows: NodeHealthRow[];
}

export function nodeHealth(
  snapshot: Pick<Snapshot, "period" | "previousRate" | "nodes">,
  params: AllocatorParams = WF_V1_PARAMS,
  config: StakingConfig = DEFAULT_STAKING_CONFIG,
): NodeHealth {
  const R = snapshot.previousRate;
  const rows = snapshot.nodes.map((n): NodeHealthRow => {
    const room = nodeRoom(n.stakeRewarded, n.maxStake, params.bufferBps);
    const flags: NodeFlag[] = [];
    if (n.stakeRewarded > n.maxStake) flags.push("over-cap");
    else if (room === 0n) flags.push("near-cap");
    return {
      nodeId: n.nodeId,
      accountId: n.accountId,
      description: n.description,
      stakeRewarded: n.stakeRewarded,
      maxStake: n.maxStake,
      rate: nodeRate({ networkRate: R, stakeRewardStart: n.stakeRewarded, maxStake: n.maxStake }, config),
      fillBps: n.maxStake > 0n ? (n.stakeRewarded * 10_000n) / n.maxStake : 10_000n,
      room,
      flags,
    };
  });
  return { period: snapshot.period, networkRate: R, rows: rows.sort((a, b) => a.nodeId - b.nodeId) };
}

/** A value as it crosses HTTP: bigints become decimal strings (money never travels as a float). */
export type Wire<T> = T extends bigint
  ? string
  : T extends readonly (infer U)[]
    ? Wire<U>[]
    : T extends object
      ? { [K in keyof T]: Wire<T[K]> }
      : T;

export function toWire<T>(value: T): Wire<T> {
  return JSON.parse(
    JSON.stringify(value, (_k, v: unknown) => (typeof v === "bigint" ? v.toString() : v)),
  ) as Wire<T>;
}
