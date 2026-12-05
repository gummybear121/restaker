import type { StakingConfig } from "./config.ts";
import { DEFAULT_STAKING_CONFIG } from "./config.ts";
import type { AllocatorParams, MoveVerdict } from "./move-economics.ts";
import { moveEconomics, moveVerdict, WF_V1_PARAMS } from "./move-economics.ts";
import { nodeRate, nodeRoom } from "./node-rate.ts";
import type { StakeMove } from "./projection.ts";
import type { NodeState, Snapshot } from "./snapshot.ts";
import type { Period, RatePerHbar, Tinybar } from "./units.ts";
import { SECONDS_PER_DAY, wholeHbar } from "./units.ts";

/**
 * Allocator wf-v1 (build plan Section 3.3, ADR-0003): capacity-aware water-filling with a buffer,
 * hysteresis and move limits. Pure and deterministic: the same inputs give the same proposals, in
 * the same order, whatever order the clients arrive in.
 */
export const WF_V1_ALGO_VERSION = "wf-v1";

/** Section 3.3 steps 2 and 7. Kept apart from WF_V1_PARAMS, which the `algo` ledger message publishes. */
export interface AllocatorLimits {
  /** At most this share of a node's capacity (at the start of the period) is sent to it in one period. */
  maxCapacityShareBps: bigint;
  /** At most one move per client per this many periods. */
  minPeriodsBetweenMoves: number;
  /** Look-back for the node-history filters (new node, stake swing). */
  historyPeriods: number;
  /** A node whose day-over-day stake_rewarded moved by more than this share of max_stake is excluded. */
  swingBps: bigint;
}

export const WF_V1_LIMITS: Readonly<AllocatorLimits> = Object.freeze({
  maxCapacityShareBps: 5_000n,
  minPeriodsBetweenMoves: 30,
  historyPeriods: 14,
  swingBps: 1_000n,
});

export interface AllocationClient {
  clientId: string;
  accountId: string;
  /** Mirror `staked_node_id`; null when the account stakes to an account or not at all. */
  stakedNodeId: number | null;
  /** Account balance, tinybar. Rewards are earned on whole HBAR. */
  stake: Tinybar;
  declineReward: boolean;
  /** Period of the client's last move, if any. */
  lastMovePeriod?: Period;
  /** Nodes the holder does not want to stake to. */
  avoidNodes?: readonly number[];
}

export type SkipReason =
  | "not-staked-to-node"
  | "declines-reward"
  | "no-stake"
  | "moved-recently"
  | "too-large"
  | "no-capacity"
  | Exclude<MoveVerdict, "move">;

export interface Proposal {
  clientId: string;
  accountId: string;
  fromNode: number;
  /** The source node_id is not in the snapshot: it was removed and pays nothing. */
  fromRemoved: boolean;
  toNode: number;
  stake: Tinybar;
  /** What the client earns per HBAR per day by staying, after earlier proposals left the source node. */
  rateOld: RatePerHbar;
  /** What the target pays per HBAR per day after this and earlier proposals (it stays under its cap). */
  rateNew: RatePerHbar;
  projectedDailyGain: Tinybar;
  forfeit: Tinybar;
  breakevenDays: bigint | undefined;
  algoVersion: string;
  snapshotHash: string;
  period: Period;
}

export interface Skip {
  clientId: string;
  reason: SkipReason;
}

export interface NodeAllocation {
  nodeId: number;
  /** Room under max_stake × (1 − β) at the start, after committed moves. */
  capacityStart: Tinybar;
  /** The most this period may send to the node: capacityStart × maxCapacityShare. */
  budget: Tinybar;
  assignedIn: Tinybar;
  assignedOut: Tinybar;
  /** Rate the node pays after all proposals and committed moves. */
  projectedRate: RatePerHbar;
  /** Why the node is not a target, if it is excluded. */
  excluded?: string;
}

export interface AllocationResult {
  algoVersion: string;
  period: Period;
  snapshotHash: string;
  networkRate: RatePerHbar;
  proposals: Proposal[];
  skipped: Skip[];
  nodes: NodeAllocation[];
}

export interface AllocationInput {
  snapshot: Pick<Snapshot, "period" | "previousRate" | "nodes">;
  /** Content address of the snapshot (archive sha256); recorded on every proposal. */
  snapshotHash: string;
  clients: readonly AllocationClient[];
  /** R used for the projection. Defaults to the published R (snapshot.previousRate). */
  networkRate?: RatePerHbar;
  /** Nodes that must not receive stake, with the reason (node events, leaving flags, history filters). */
  exclusions?: ReadonlyMap<number, string>;
  /** Restaker's own moves already committed for this period; they count against room and budget. */
  committed?: readonly StakeMove[];
  params?: AllocatorParams;
  limits?: AllocatorLimits;
  config?: StakingConfig;
}

interface NodeBook {
  node: Pick<NodeState, "nodeId" | "stakeRewarded" | "maxStake">;
  /** stake_rewarded after committed moves and proposals so far. */
  stake: Tinybar;
  capacityStart: Tinybar;
  budget: Tinybar;
  assignedIn: Tinybar;
  assignedOut: Tinybar;
  excluded: string | undefined;
}

/** a/b < c/d for non-negative a, c and positive b, d. */
function lessFill(a: Tinybar, b: Tinybar, c: Tinybar, d: Tinybar): boolean {
  return a * d < c * b;
}

function compareClients(a: AllocationClient, b: AllocationClient): number {
  if (a.stake !== b.stake) return a.stake > b.stake ? -1 : 1;
  if (a.accountId !== b.accountId) return a.accountId < b.accountId ? -1 : 1;
  return a.clientId < b.clientId ? -1 : a.clientId > b.clientId ? 1 : 0;
}

/**
 * Section 3.3 steps 2 to 8.
 *
 * - Candidates: clients on a removed node (rate 0) or on a node paying less than R, that pass the
 *   hysteresis and minimum-gain rules (moveVerdict) against the source's *projected* rate. As earlier
 *   proposals take stake off a crowded node its rate recovers, and later clients there stop qualifying.
 * - Largest stake first. Each goes to the eligible node with the lowest fill (stake / max_stake) whose
 *   remaining room under max_stake × (1 − β) and remaining per-period budget both fit the whole stake.
 *   Accounts are never split.
 */
export function allocateWfV1(input: AllocationInput): AllocationResult {
  const params = input.params ?? WF_V1_PARAMS;
  const limits = input.limits ?? WF_V1_LIMITS;
  const config = input.config ?? DEFAULT_STAKING_CONFIG;
  const R = input.networkRate ?? input.snapshot.previousRate;
  const period = input.snapshot.period;

  const books = new Map<number, NodeBook>();
  for (const n of [...input.snapshot.nodes].sort((a, b) => a.nodeId - b.nodeId)) {
    books.set(n.nodeId, {
      node: n,
      stake: n.stakeRewarded,
      capacityStart: 0n,
      budget: 0n,
      assignedIn: 0n,
      assignedOut: 0n,
      excluded: input.exclusions?.get(n.nodeId),
    });
  }
  for (const m of input.committed ?? []) {
    const from = books.get(m.from);
    if (from) from.stake = from.stake > m.stake ? from.stake - m.stake : 0n;
    const to = books.get(m.to);
    if (to) to.stake += m.stake;
  }
  for (const b of books.values()) {
    b.capacityStart = nodeRoom(b.stake, b.node.maxStake, params.bufferBps);
    b.budget = (b.capacityStart * limits.maxCapacityShareBps) / 10_000n;
  }

  const rateOf = (b: NodeBook | undefined): RatePerHbar =>
    b ? nodeRate({ networkRate: R, stakeRewardStart: b.stake, maxStake: b.node.maxStake }, config) : 0n;

  const proposals: Proposal[] = [];
  const skipped: Skip[] = [];
  const skip = (c: AllocationClient, reason: SkipReason) => skipped.push({ clientId: c.clientId, reason });

  for (const c of [...input.clients].sort(compareClients)) {
    if (c.stakedNodeId === null) {
      skip(c, "not-staked-to-node");
      continue;
    }
    if (c.declineReward) {
      skip(c, "declines-reward");
      continue;
    }
    if (wholeHbar(c.stake) === 0n) {
      skip(c, "no-stake");
      continue;
    }
    if (c.lastMovePeriod !== undefined && period - c.lastMovePeriod < limits.minPeriodsBetweenMoves) {
      skip(c, "moved-recently");
      continue;
    }

    const source = books.get(c.stakedNodeId);
    const rateOld = rateOf(source);
    const verdict = moveVerdict(R, rateOld, params);
    if (verdict !== "move") {
      skip(c, verdict);
      continue;
    }

    let best: NodeBook | undefined;
    let fitsSomewhere = false;
    for (const b of books.values()) {
      // "too-large" depends only on node size, never on exclusions or today's room.
      const usable = (b.node.maxStake * (10_000n - params.bufferBps)) / 10_000n;
      if (c.stake <= usable) fitsSomewhere = true;
      if (b.node.nodeId === c.stakedNodeId || b.excluded !== undefined) continue;
      if (c.avoidNodes?.includes(b.node.nodeId)) continue;
      const room = b.capacityStart - b.assignedIn;
      const budget = b.budget - b.assignedIn;
      if (c.stake > room || c.stake > budget) continue;
      if (!best || lessFill(b.stake, b.node.maxStake, best.stake, best.node.maxStake)) best = b;
    }
    if (!best) {
      skip(c, fitsSomewhere ? "no-capacity" : "too-large");
      continue;
    }

    best.stake += c.stake;
    best.assignedIn += c.stake;
    if (source) {
      source.stake = source.stake > c.stake ? source.stake - c.stake : 0n;
      source.assignedOut += c.stake;
    }
    const rateNew = rateOf(best);
    const econ = moveEconomics(c.stake, rateOld, rateNew, params);
    proposals.push({
      clientId: c.clientId,
      accountId: c.accountId,
      fromNode: c.stakedNodeId,
      fromRemoved: source === undefined,
      toNode: best.node.nodeId,
      stake: c.stake,
      rateOld,
      rateNew,
      projectedDailyGain: econ.dailyGain,
      forfeit: econ.forfeit,
      breakevenDays: econ.breakevenDays,
      algoVersion: WF_V1_ALGO_VERSION,
      snapshotHash: input.snapshotHash,
      period,
    });
  }

  return {
    algoVersion: WF_V1_ALGO_VERSION,
    period,
    snapshotHash: input.snapshotHash,
    networkRate: R,
    proposals,
    skipped,
    nodes: [...books.values()].map((b) => ({
      nodeId: b.node.nodeId,
      capacityStart: b.capacityStart,
      budget: b.budget,
      assignedIn: b.assignedIn,
      assignedOut: b.assignedOut,
      projectedRate: rateOf(b),
      ...(b.excluded !== undefined ? { excluded: b.excluded } : {}),
    })),
  };
}

export interface HistoryExclusions {
  exclusions: Map<number, string>;
  /** False when the history does not reach back `historyPeriods`: new nodes cannot be told apart. */
  complete: boolean;
}

/**
 * The two Section 3.3 target filters that need only archived snapshots:
 * - "new": the node is absent from the snapshot `historyPeriods` before the latest one;
 * - "swing": its stake_rewarded moved by more than swingBps × max_stake between two consecutive
 *   snapshots in the window (the intraday-flow risk seen on 0.0.21).
 * NODEUPDATE/NODEDELETE and "leaving" flags come from the node-event watcher, not from here.
 * With incomplete history every node not present since the window's first snapshot is excluded as
 * "new" (fail closed), and `complete` is false.
 */
export function exclusionsFromHistory(
  history: readonly Pick<Snapshot, "period" | "nodes">[],
  limits: AllocatorLimits = WF_V1_LIMITS,
): HistoryExclusions {
  const sorted = [...history].sort((a, b) => a.period - b.period);
  const latest = sorted.at(-1);
  const exclusions = new Map<number, string>();
  if (!latest) return { exclusions, complete: false };
  const from = latest.period - limits.historyPeriods;
  const window = sorted.filter((s) => s.period >= from);
  const first = window[0];
  const complete = first?.period === from;
  const seenAtStart = new Set(first && complete ? first.nodes.map((n) => n.nodeId) : []);

  for (const n of latest.nodes) {
    if (!seenAtStart.has(n.nodeId)) exclusions.set(n.nodeId, complete ? "new" : "new-or-unknown-history");
  }
  for (let i = 1; i < window.length; i++) {
    const prev = window[i - 1];
    const cur = window[i];
    if (!prev || !cur || cur.period !== prev.period + 1) continue;
    const before = new Map(prev.nodes.map((n) => [n.nodeId, n.stakeRewarded]));
    for (const n of cur.nodes) {
      const b = before.get(n.nodeId);
      if (b === undefined || exclusions.has(n.nodeId)) continue;
      const swing = n.stakeRewarded > b ? n.stakeRewarded - b : b - n.stakeRewarded;
      if (swing * 10_000n > limits.swingBps * n.maxStake)
        exclusions.set(n.nodeId, `swing in period ${cur.period}`);
    }
  }
  return { exclusions, complete };
}

/** Signing closes at 23:45 UTC (Section 3.3): a move that lands after midnight forfeits another day. */
export const SIGNING_CLOSES_SECOND_OF_DAY = 23 * 3600 + 45 * 60;

export function signingOpen(now: Date): boolean {
  const secondOfDay = Math.floor(now.getTime() / 1000) % SECONDS_PER_DAY;
  return secondOfDay < SIGNING_CLOSES_SECOND_OF_DAY;
}

/**
 * Click-time re-check (Phase 2 task C2): does `toNode` still have room for `stake` against the latest
 * snapshot plus Restaker's committed moves for the period? Returns null when it does, else why not.
 */
export function moveRoomProblem(
  snapshot: Pick<Snapshot, "nodes">,
  committed: readonly StakeMove[],
  toNode: number,
  stake: Tinybar,
  params: AllocatorParams = WF_V1_PARAMS,
): string | null {
  const node = snapshot.nodes.find((n) => n.nodeId === toNode);
  if (!node) return `node ${toNode} is not in the latest snapshot`;
  let s = node.stakeRewarded;
  for (const m of committed) {
    if (m.to === toNode) s += m.stake;
    if (m.from === toNode) s = s > m.stake ? s - m.stake : 0n;
  }
  const room = nodeRoom(s, node.maxStake, params.bufferBps);
  return stake <= room
    ? null
    : `node ${toNode} has room for ${wholeHbar(room)} HBAR, the move needs ${wholeHbar(stake)}`;
}
