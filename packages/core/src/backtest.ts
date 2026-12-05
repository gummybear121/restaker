import type { AllocationClient, AllocatorLimits } from "./allocator.ts";
import { allocateWfV1, WF_V1_LIMITS } from "./allocator.ts";
import type { StakingConfig } from "./config.ts";
import { DEFAULT_STAKING_CONFIG } from "./config.ts";
import type { AllocatorParams } from "./move-economics.ts";
import { WF_V1_PARAMS } from "./move-economics.ts";
import { nodeRate } from "./node-rate.ts";
import type { NodeState, Snapshot } from "./snapshot.ts";
import type { Period, RatePerHbar, Tinybar } from "./units.ts";
import { wholeHbar } from "./units.ts";

/**
 * Back-test harness for wf-v1 (build plan Phase 2 task B2).
 *
 * Replays consecutive daily snapshots with a cohort of accounts overlaid. The cohort's stake is assumed
 * to be inside each snapshot's numbers already, at the cohort member's starting node (true for a cohort
 * drawn from real crawl balances), so a simulated move takes it off the source and adds it to the target
 * from the next snapshot on. Every proposal is assumed accepted on the day it is made.
 *
 * Timing follows the protocol: snapshot D holds stake at the start of D and R for D − 1, so the rate a
 * node pays for D is nodeRate(R(D), stake at start of D) with R(D) taken from snapshot D + 1. The last
 * snapshot is therefore never scored. A move on D forfeits D (forfeitDays) and earns the new node from D + 1.
 */
export interface BacktestMember {
  clientId: string;
  accountId: string;
  /** Node at the start of the series; a node_id absent from the snapshots is a removed node. */
  startNode: number;
  /** Constant over the series (tinybar). */
  stake: Tinybar;
}

export interface BacktestDay {
  snapshot: Pick<Snapshot, "period" | "previousRate" | "nodes">;
  /** Target exclusions for that day (node events, history filters); none if omitted. */
  exclusions?: ReadonlyMap<number, string>;
}

export interface BacktestMove {
  clientId: string;
  period: Period;
  from: number;
  to: number;
  stake: Tinybar;
  /** The target paid less than R on some scored day within horizonDays after the move. */
  breached: boolean;
  /** The same client was moved again later in the series. */
  reversed: boolean;
}

export interface BacktestDayResult {
  period: Period;
  networkRate: RatePerHbar;
  moves: number;
  /** Σ max(0, stake_rewarded − max_stake) over live nodes, without and with the cohort's moves. */
  overCapBaseline: Tinybar;
  overCapSimulated: Tinybar;
  /** Cohort reward for the day, actual and if every member had stayed put. */
  reward: Tinybar;
  rewardStayPut: Tinybar;
}

export interface BacktestReport {
  periodFrom: Period;
  periodTo: Period;
  /** Scored days: every snapshot but the last. */
  scoredDays: number;
  members: number;
  moves: BacktestMove[];
  /** Σ (reward − rewardStayPut) over scored days. Includes the forfeited days. */
  uplift: Tinybar;
  /** Reward lost on move days, at the rate the mover would otherwise have earned. */
  forfeited: Tinybar;
  breaches: number;
  reversals: number;
  days: BacktestDayResult[];
}

export interface BacktestOptions {
  params?: AllocatorParams;
  limits?: AllocatorLimits;
  config?: StakingConfig;
  snapshotHash?: (period: Period) => string;
}

interface MemberState {
  m: BacktestMember;
  node: number;
  lastMovePeriod: Period | undefined;
  moveIdx: number[];
}

const sumOverCap = (nodes: readonly { stake: Tinybar; maxStake: Tinybar }[]): Tinybar =>
  nodes.reduce((acc, n) => acc + (n.stake > n.maxStake ? n.stake - n.maxStake : 0n), 0n);

export function backtestWfV1(
  days: readonly BacktestDay[],
  cohort: readonly BacktestMember[],
  opts: BacktestOptions = {},
): BacktestReport {
  const params = opts.params ?? WF_V1_PARAMS;
  const limits = opts.limits ?? WF_V1_LIMITS;
  const config = opts.config ?? DEFAULT_STAKING_CONFIG;
  const sorted = [...days].sort((a, b) => a.snapshot.period - b.snapshot.period);
  if (sorted.length < 2) throw new Error("a back-test needs at least two consecutive snapshots");
  for (let i = 1; i < sorted.length; i++) {
    const prev = sorted[i - 1]?.snapshot.period ?? 0;
    if (sorted[i]?.snapshot.period !== prev + 1) throw new Error(`gap in the series after period ${prev}`);
  }
  if (new Set(cohort.map((m) => m.clientId)).size !== cohort.length) throw new Error("duplicate clientId");

  const overlay = new Map<number, Tinybar>();
  const add = (node: number, delta: Tinybar) => overlay.set(node, (overlay.get(node) ?? 0n) + delta);
  const members: MemberState[] = cohort.map((m) => ({
    m,
    node: m.startNode,
    lastMovePeriod: undefined,
    moveIdx: [],
  }));
  const moves: BacktestMove[] = [];
  const results: BacktestDayResult[] = [];
  let uplift = 0n;
  let forfeited = 0n;

  for (let i = 0; i + 1 < sorted.length; i++) {
    const day = sorted[i];
    const next = sorted[i + 1];
    if (!day || !next) break;
    const period = day.snapshot.period;
    const R = next.snapshot.previousRate;

    const effective: NodeState[] = day.snapshot.nodes.map((n) => {
      const s = n.stakeRewarded + (overlay.get(n.nodeId) ?? 0n);
      return { ...n, stakeRewarded: s > 0n ? s : 0n } as NodeState;
    });
    const byId = new Map(effective.map((n) => [n.nodeId, n]));
    const rateAt = (node: number, extra: Tinybar = 0n): RatePerHbar => {
      const n = byId.get(node);
      if (!n) return 0n;
      return nodeRate(
        { networkRate: R, stakeRewardStart: n.stakeRewarded + extra, maxStake: n.maxStake },
        config,
      );
    };

    // Breaches: a target paying less than R within the horizon after the move.
    for (const mv of moves) {
      if (!mv.breached && period > mv.period && period - mv.period <= Number(params.horizonDays)) {
        if (rateAt(mv.to) < R) mv.breached = true;
      }
    }

    const allocation = allocateWfV1({
      snapshot: { period, previousRate: day.snapshot.previousRate, nodes: effective },
      snapshotHash: opts.snapshotHash?.(period) ?? `backtest:${period}`,
      clients: members.map((s): AllocationClient => ({
        clientId: s.m.clientId,
        accountId: s.m.accountId,
        stakedNodeId: s.node,
        stake: s.m.stake,
        declineReward: false,
        ...(s.lastMovePeriod !== undefined ? { lastMovePeriod: s.lastMovePeriod } : {}),
      })),
      ...(day.exclusions ? { exclusions: day.exclusions } : {}),
      params,
      limits,
      config,
    });
    const movers = new Map(allocation.proposals.map((p) => [p.clientId, p]));

    let reward = 0n;
    let rewardStayPut = 0n;
    for (const s of members) {
      const hbar = wholeHbar(s.m.stake);
      const current = hbar * rateAt(s.node);
      // Stay-put counterfactual: the start node with this member's own stake still on it.
      const stayPut = hbar * rateAt(s.m.startNode, s.node === s.m.startNode ? 0n : s.m.stake);
      const p = movers.get(s.m.clientId);
      let earned = current;
      if (p && params.forfeitDays > 0n) {
        earned = 0n;
        forfeited += current;
      }
      reward += earned;
      rewardStayPut += stayPut;
      if (p) {
        for (const idx of s.moveIdx) {
          const prior = moves[idx];
          if (prior) prior.reversed = true;
        }
        add(p.fromNode, -p.stake);
        add(p.toNode, p.stake);
        s.moveIdx.push(moves.length);
        moves.push({
          clientId: p.clientId,
          period,
          from: p.fromNode,
          to: p.toNode,
          stake: p.stake,
          breached: false,
          reversed: false,
        });
        s.node = p.toNode;
        s.lastMovePeriod = period;
      }
    }
    uplift += reward - rewardStayPut;
    results.push({
      period,
      networkRate: R,
      moves: allocation.proposals.length,
      overCapBaseline: sumOverCap(
        day.snapshot.nodes.map((n) => ({ stake: n.stakeRewarded, maxStake: n.maxStake })),
      ),
      overCapSimulated: sumOverCap(effective.map((n) => ({ stake: n.stakeRewarded, maxStake: n.maxStake }))),
      reward,
      rewardStayPut,
    });
  }

  return {
    periodFrom: sorted[0]?.snapshot.period ?? 0,
    periodTo: sorted.at(-1)?.snapshot.period ?? 0,
    scoredDays: results.length,
    members: cohort.length,
    moves,
    uplift,
    forfeited,
    breaches: moves.filter((m) => m.breached).length,
    reversals: moves.filter((m) => m.reversed).length,
    days: results,
  };
}
