import { STALE_DAYS } from "./checker.ts";
import type { StakingConfig } from "./config.ts";
import { DEFAULT_STAKING_CONFIG } from "./config.ts";
import type { Account } from "./mirror/schemas.ts";
import type { AllocatorParams } from "./move-economics.ts";
import { WF_V1_PARAMS } from "./move-economics.ts";
import type { NodeEvent } from "./node-events.ts";
import { nodeRate, nodeRoom } from "./node-rate.ts";
import { stakePeriodStartOf } from "./payout-keeper.ts";
import type { NodeState, Snapshot } from "./snapshot.ts";
import { findNode } from "./snapshot.ts";
import type { Period, RatePerHbar, Tinybar, WholeHbar } from "./units.ts";
import { wholeHbar } from "./units.ts";

/**
 * Holder-facing alerts (free tier "the check, the move button and alerts", build plan Section 3.2;
 * risk T7 "Same-day alerts"; Phase 2 task A segments; the 365-day protection of task E).
 *
 * Pure: compares one holder between two snapshots and says what to tell them. Delivery (email,
 * in-app) and wording beyond a short title live elsewhere; every number is an engine fact.
 *
 * Rule: an alert fires on a rising edge, when a condition holds in the current view and did not hold
 * in the baseline. The baseline is the stored {@link HolderAlertState} when it describes the same
 * staked node, otherwise the previous view (previous snapshot + previous account state). So:
 * - a condition that persists never alerts twice, across any number of periods, while the caller
 *   stores and passes back the returned `state`;
 * - without a state the alert is a pure snapshot-to-snapshot crossing (e.g. "node_id in the previous
 *   snapshot, absent now"); a condition already present in the previous view is not news;
 * - a kind never alerts twice in one period (`state.lastAlerted`), even on a re-run.
 */

export type HolderAlertKind =
  | "node-removed" // the staked node_id left the snapshot: earns 0, pending reward forfeited
  | "node-over-cap" // the node crossed max_stake: its rate fell below R
  | "node-near-cap" // the node has no room left under the β buffer (watch)
  | "node-changed" // NODEUPDATE/NODEDELETE seen on the node (node-events diff)
  | "stale" // unpaid days crossed 300, 330 or 350 (365-day forfeit ahead)
  | "recovered"; // a node that was over cap pays R again

/** Highest first. */
export type HolderAlertSeverity = "critical" | "warning" | "watch" | "info";

const SEVERITY_RANK: Record<HolderAlertSeverity, number> = { critical: 0, warning: 1, watch: 2, info: 3 };
const KIND_RANK: Record<HolderAlertKind, number> = {
  "node-removed": 0,
  stale: 1,
  "node-over-cap": 2,
  "node-changed": 3,
  "node-near-cap": 4,
  recovered: 5,
};

/** Unpaid-day thresholds that alert; the first is the payout keeper's STALE_DAYS. */
export const STALE_ALERT_DAYS = [STALE_DAYS, 330, 350] as const;
/** 0 = below every threshold. */
export type StaleLevel = 0 | (typeof STALE_ALERT_DAYS)[number];

/** The staked node's cap status at one snapshot. */
export type NodeCondition = "removed" | "over-cap" | "near-cap" | "ok";

export interface NodeRemovedFacts {
  nodeId: number;
  /** Node account ID from the last snapshot that listed the node; undefined if none did. */
  nodeAccountId: string | undefined;
  /** Last period the node was seen (the previous snapshot), when it was. */
  lastSeenPeriod: Period | undefined;
  stakeHbar: WholeHbar;
  networkRate: RatePerHbar;
  /** The node now pays 0: stake × R. */
  dailyLoss: Tinybar;
  /** Mirror pending_reward in the previous account state: what the removal forfeits (the current value is phantom). */
  pendingRewardForfeited: Tinybar;
}

export interface NodeOverCapFacts {
  nodeId: number;
  nodeAccountId: string;
  stakeRewarded: Tinybar;
  maxStake: Tinybar;
  /** The node's projected rate this period, tinybar per HBAR. */
  rate: RatePerHbar;
  /** The node's projected rate in the previous snapshot; undefined if it was not listed. */
  previousRate: RatePerHbar | undefined;
  networkRate: RatePerHbar;
  stakeHbar: WholeHbar;
  /** stake × (R − rate). */
  dailyLoss: Tinybar;
}

export interface NodeNearCapFacts {
  nodeId: number;
  nodeAccountId: string;
  stakeRewarded: Tinybar;
  maxStake: Tinybar;
  /** stake_rewarded / max_stake in basis points. */
  fillBps: bigint;
  /** Rewarded stake the node can still take before its rate drops below R (max_stake − stake_rewarded). */
  headroom: Tinybar;
  bufferBps: bigint;
}

export interface NodeChangedFacts {
  nodeId: number;
  /** The node's updated/deleted events in the alert window, ascending period. */
  events: NodeEvent[];
}

export interface StaleFacts {
  nodeId: number;
  /** Threshold just crossed (300, 330 or 350). */
  threshold: (typeof STALE_ALERT_DAYS)[number];
  unpaidDays: number;
  /** Period of the mirror stake_period_start. */
  stakePeriodStart: Period;
  /** First period in which a payout loses periods to the 365-day limit (as in the payout keeper). */
  forfeitStartsPeriod: Period;
  daysUntilForfeit: number;
  /** Mirror pending_reward now. */
  pendingReward: Tinybar;
}

export interface RecoveredFacts {
  nodeId: number;
  nodeAccountId: string;
  stakeRewarded: Tinybar;
  maxStake: Tinybar;
  rate: RatePerHbar;
  networkRate: RatePerHbar;
  /** The node is back under max_stake but still has no room under β. */
  nearCap: boolean;
}

interface AlertOf<K extends HolderAlertKind, F> {
  /** `${kind}:${accountId}:${period}`: stable, for de-duplication by the delivery layer. */
  id: string;
  kind: K;
  severity: HolderAlertSeverity;
  accountId: string;
  /** The current snapshot's period. */
  period: Period;
  title: string;
  facts: F;
}

export type HolderAlert =
  | AlertOf<"node-removed", NodeRemovedFacts>
  | AlertOf<"node-over-cap", NodeOverCapFacts>
  | AlertOf<"node-near-cap", NodeNearCapFacts>
  | AlertOf<"node-changed", NodeChangedFacts>
  | AlertOf<"stale", StaleFacts>
  | AlertOf<"recovered", RecoveredFacts>;

/**
 * What the caller stores per holder after each run and passes back next time. JSON-safe (numbers,
 * strings, null only). It records the conditions as of `period`, which is what the holder has been
 * told; a condition alerts again only after it has cleared and come back.
 */
export interface HolderAlertState {
  accountId: string;
  /** Period of the snapshot this state describes. */
  period: Period;
  /** The earning staked node_id; null when not node-staked, declined or deleted (nothing is tracked). */
  nodeId: number | null;
  /** That node's condition; null when nodeId is null. */
  node: NodeCondition | null;
  /** Highest stale threshold reached for this stake_period_start; null when not tracked. */
  stale: { stakePeriodStart: Period; level: StaleLevel } | null;
  /** Last period in which each kind alerted. */
  lastAlerted: Partial<Record<HolderAlertKind, Period>>;
}

/** One side of the comparison: a snapshot and the holder's mirror account state at that time. */
export interface HolderView {
  snapshot: Snapshot;
  account: Account;
}

export interface HolderAlertOptions {
  /** The state returned by the last run for this holder. */
  state?: HolderAlertState | undefined;
  /** Node events (node-events.ts); only updated/deleted events on the holder's node inside the window count. */
  nodeEvents?: readonly NodeEvent[] | undefined;
  params?: AllocatorParams | undefined;
  config?: StakingConfig | undefined;
}

export interface HolderAlertResult {
  /** Most severe first. */
  alerts: HolderAlert[];
  /** Store it and pass it back on the next run. */
  state: HolderAlertState;
}

/** Cap status of a node_id at one snapshot. */
export function nodeCondition(
  snapshot: Snapshot,
  nodeId: number,
  params: AllocatorParams = WF_V1_PARAMS,
): NodeCondition {
  const node = findNode(snapshot, nodeId);
  if (!node) return "removed";
  if (node.stakeRewarded > node.maxStake) return "over-cap";
  if (nodeRoom(node.stakeRewarded, node.maxStake, params.bufferBps) === 0n) return "near-cap";
  return "ok";
}

/** Highest stale threshold strictly exceeded by `unpaidDays` (the checker's "> 300"). */
export function staleLevel(unpaidDays: number): StaleLevel {
  let level: StaleLevel = 0;
  for (const t of STALE_ALERT_DAYS) if (unpaidDays > t) level = t;
  return level;
}

/** The node_id whose reward the holder depends on, or null when nothing is tracked. */
function earningNodeId(account: Account): number | null {
  if (account.deleted || account.decline_reward) return null;
  return account.staked_node_id;
}

function rateOf(snapshot: Snapshot, node: NodeState, config: StakingConfig): RatePerHbar {
  return nodeRate(
    { networkRate: snapshot.previousRate, stakeRewardStart: node.stakeRewarded, maxStake: node.maxStake },
    config,
  );
}

/** Stale level of a live, earning view; 0 when the node is removed or stake_period_start is unset. */
function viewStale(view: HolderView, nodeId: number): { start: Period; level: StaleLevel } | undefined {
  const start = stakePeriodStartOf(view.account);
  if (start === undefined) return undefined;
  if (!findNode(view.snapshot, nodeId)) return { start, level: 0 };
  return { start, level: staleLevel(view.snapshot.period - start) };
}

const label = (nodeId: number, accountId: string | undefined) =>
  accountId ? `${accountId} (node_id ${nodeId})` : `node_id ${nodeId}`;

/**
 * Alerts for one holder between `previous` and `current` (same account, previous.period < current.period).
 * Throws RangeError on mismatched accounts, periods out of order, or a state from a later period.
 */
export function holderAlerts(
  previous: HolderView,
  current: HolderView,
  options: HolderAlertOptions = {},
): HolderAlertResult {
  const params = options.params ?? WF_V1_PARAMS;
  const config = options.config ?? DEFAULT_STAKING_CONFIG;
  const { state } = options;
  const accountId = current.account.account;
  const period = current.snapshot.period;

  if (previous.account.account !== accountId)
    throw new RangeError(`previous account ${previous.account.account} is not ${accountId}`);
  if (previous.snapshot.period >= period)
    throw new RangeError(`previous period ${previous.snapshot.period} is not before ${period}`);
  if (state && state.accountId !== accountId)
    throw new RangeError(`state is for ${state.accountId}, not ${accountId}`);
  if (state && state.period > period)
    throw new RangeError(`state is for period ${state.period}, after ${period}`);

  const lastAlerted: Partial<Record<HolderAlertKind, Period>> = { ...state?.lastAlerted };
  const nodeId = earningNodeId(current.account);
  if (nodeId === null) {
    return { alerts: [], state: { accountId, period, nodeId: null, node: null, stale: null, lastAlerted } };
  }

  const sameNodeState = state?.nodeId === nodeId ? state : undefined;
  const R = current.snapshot.previousRate;
  const stake = current.account.balance.balance;
  const stakeHbar = wholeHbar(stake);
  const node = findNode(current.snapshot, nodeId);
  const prevNode = findNode(previous.snapshot, nodeId);

  // Node condition: baseline is the stored state for this node, else the previous snapshot.
  const cond = nodeCondition(current.snapshot, nodeId, params);
  const baseCond: NodeCondition = sameNodeState?.node ?? nodeCondition(previous.snapshot, nodeId, params);

  // Stale: baseline is the stored level for this stake_period_start, else the previous view's.
  const curStale = viewStale(current, nodeId);
  let baseStaleLevel: StaleLevel = 0;
  if (curStale) {
    if (sameNodeState?.stale) {
      if (sameNodeState.stale.stakePeriodStart === curStale.start) baseStaleLevel = sameNodeState.stale.level;
    } else {
      const prevStale = earningNodeId(previous.account) === nodeId ? viewStale(previous, nodeId) : undefined;
      if (prevStale?.start === curStale.start) baseStaleLevel = prevStale.level;
    }
  }

  const candidates: HolderAlert[] = [];
  const make = <K extends HolderAlertKind, F>(
    kind: K,
    severity: HolderAlertSeverity,
    title: string,
    facts: F,
  ): AlertOf<K, F> => ({
    id: `${kind}:${accountId}:${period}`,
    kind,
    severity,
    accountId,
    period,
    title,
    facts,
  });

  const removedNow = cond === "removed" && baseCond !== "removed";
  if (removedNow) {
    const nodeAccountId = prevNode?.accountId;
    candidates.push(
      make("node-removed", "critical", `Your node ${label(nodeId, nodeAccountId)} was removed`, {
        nodeId,
        nodeAccountId,
        lastSeenPeriod: prevNode ? previous.snapshot.period : undefined,
        stakeHbar,
        networkRate: R,
        dailyLoss: stakeHbar * R,
        pendingRewardForfeited:
          earningNodeId(previous.account) === nodeId ? previous.account.pending_reward : 0n,
      }),
    );
  }

  if (node) {
    const rate = rateOf(current.snapshot, node, config);
    if (cond === "over-cap" && baseCond !== "over-cap" && baseCond !== "removed") {
      const gap = R > rate ? R - rate : 0n;
      candidates.push(
        make("node-over-cap", "warning", `Node ${label(nodeId, node.accountId)} is over its cap`, {
          nodeId,
          nodeAccountId: node.accountId,
          stakeRewarded: node.stakeRewarded,
          maxStake: node.maxStake,
          rate,
          previousRate: prevNode ? rateOf(previous.snapshot, prevNode, config) : undefined,
          networkRate: R,
          stakeHbar,
          dailyLoss: stakeHbar * gap,
        }),
      );
    }
    if (cond === "near-cap" && baseCond === "ok") {
      candidates.push(
        make("node-near-cap", "watch", `Node ${label(nodeId, node.accountId)} is nearly full`, {
          nodeId,
          nodeAccountId: node.accountId,
          stakeRewarded: node.stakeRewarded,
          maxStake: node.maxStake,
          fillBps: node.maxStake > 0n ? (node.stakeRewarded * 10_000n) / node.maxStake : 10_000n,
          headroom: node.maxStake > node.stakeRewarded ? node.maxStake - node.stakeRewarded : 0n,
          bufferBps: params.bufferBps,
        }),
      );
    }
    if (baseCond === "over-cap" && (cond === "ok" || cond === "near-cap")) {
      candidates.push(
        make("recovered", "info", `Node ${label(nodeId, node.accountId)} pays the full rate again`, {
          nodeId,
          nodeAccountId: node.accountId,
          stakeRewarded: node.stakeRewarded,
          maxStake: node.maxStake,
          rate,
          networkRate: R,
          nearCap: cond === "near-cap",
        }),
      );
    }
  }

  // Node events: window (stored state period or previous period, current period]. A "deleted" event
  // the node-removed alert already covers (now or earlier) is not repeated.
  const since = sameNodeState ? sameNodeState.period : previous.snapshot.period;
  const removalKnown = removedNow || baseCond === "removed";
  const events = (options.nodeEvents ?? [])
    .filter(
      (e) =>
        e.nodeId === nodeId &&
        e.period > since &&
        e.period <= period &&
        (e.kind === "updated" || (e.kind === "deleted" && !removalKnown)),
    )
    .sort((a, b) => a.period - b.period);
  if (events.length > 0) {
    const nodeAccountId = node?.accountId ?? prevNode?.accountId;
    candidates.push(
      make("node-changed", "watch", `Node ${label(nodeId, nodeAccountId)} was changed`, {
        nodeId,
        events: events.map((e) => ({ ...e, fields: [...e.fields] })),
      }),
    );
  }

  if (curStale && curStale.level > baseStaleLevel && curStale.level !== 0) {
    const threshold = curStale.level;
    const unpaidDays = period - curStale.start;
    const forfeitStartsPeriod = curStale.start + config.numStoredPeriods + 2;
    candidates.push(
      make("stale", threshold === 350 ? "critical" : "warning", `Rewards unpaid for ${unpaidDays} days`, {
        nodeId,
        threshold,
        unpaidDays,
        stakePeriodStart: curStale.start,
        forfeitStartsPeriod,
        daysUntilForfeit: forfeitStartsPeriod - period,
        pendingReward: current.account.pending_reward,
      }),
    );
  }

  const alerts = candidates
    .filter((a) => lastAlerted[a.kind] !== period)
    .sort(
      (a, b) =>
        SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity] || KIND_RANK[a.kind] - KIND_RANK[b.kind],
    );
  for (const a of alerts) lastAlerted[a.kind] = period;

  return {
    alerts,
    state: {
      accountId,
      period,
      nodeId,
      node: cond,
      stale: curStale ? { stakePeriodStart: curStale.start, level: curStale.level } : null,
      lastAlerted,
    },
  };
}
