import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { AllocatorParams, LedgerMessage, PnlDaily, Snapshot } from "@restaker/core";
import {
  decodeLedgerMessage,
  formatHbar,
  periodDate,
  periodOf,
  pnlForPeriod,
  replayLedger,
  WF_V1_PARAMS,
} from "@restaker/core";
import type {
  ClientMix,
  CostTotal,
  Db,
  ExecutedMoves,
  FeeCohort,
  LatestRemovedStake,
  MetricsOutboxState,
  ProposalStats,
} from "@restaker/db";
import {
  clientMix,
  costTotals,
  executedMoves,
  feeCohort,
  latestRemovedNodeStake,
  ledgerOutboxForMetrics,
  proposalStats,
} from "@restaker/db";
import type { FileArchive } from "../archive/file-archive.ts";
import type { ShadowOutcome, ShadowProposal, SnapshotSource } from "./shadow-check.ts";
import { archiveSnapshots, checkShadowPeriod } from "./shadow-check.ts";

/**
 * Post-launch weekly metrics (build plan Phase 4 task H: "weekly dashboard, verified from HCS and the
 * mirror"). One JSON report for the 7 periods ending at `weekEnding`, with week-over-week deltas.
 *
 * Sources, stated per section so a reader knows what they can recompute:
 * - "ledger": the public HCS ledger messages alone (core ledger/messages.ts, P&L by core pnlForPeriod).
 *   Read from the outbox (confirmed, submitted and pending rows, each decoded with the core decoder) or
 *   from mirror topic records (core replayLedger): the same figures either way once everything is out.
 * - "snapshot": the archived daily mirror snapshots (whose digests the ledger anchors).
 * - "ledger+snapshot": both; e.g. buffer breaches = executed moves on the ledger against the snapshot
 *   of the morning after.
 * - "db": private figures only the database holds (tiers, segments of clients, time to sign). Published
 *   aggregate-only: no account ID, and a count of 1 to 4 is shown as "<5" (with one more cell hidden
 *   when that alone would let it be subtracted back from the total).
 *
 * The ledger names holders by account ID or salted hash; the report never lists them.
 */

type Msg<T extends LedgerMessage["t"]> = Extract<LedgerMessage, { t: T }>;

export const WEEK_PERIODS = 7;
/** The window of the monthly allowance churn, periods. */
export const CHURN_WINDOW_PERIODS = 30;
export const MIN_PUBLIC_COUNT = 5;

export type MetricSource = "ledger" | "snapshot" | "ledger+snapshot" | "db" | "ledger+db";
/** A count, "<5" for 1 to 4, or "hidden" for a cell withheld so a "<5" cannot be subtracted back. */
export type PublicCount = number | "<5" | "hidden";

// ---------------------------------------------------------------------------------------------------
// Inputs
// ---------------------------------------------------------------------------------------------------

export interface LedgerRejection {
  /** The outbox msg_id or the topic sequence number, when known. */
  ref: string | null;
  reason: string;
}

export interface LedgerInput {
  from: "outbox" | "topic";
  /** Decoded messages, each id once (the first occurrence). */
  messages: LedgerMessage[];
  rejected: LedgerRejection[];
  /** Outbox only: messages by state. `pending` and `submitted` are not on the topic yet. */
  outbox?: Record<MetricsOutboxState | "failed", number>;
}

export type LedgerSource = () => Promise<LedgerInput>;

/** Decodes outbox payloads: the messages as the topic will hold them once the outbox drains. */
export function outboxLedger(db: Db): LedgerSource {
  return async () => {
    const { rows, failed } = await ledgerOutboxForMetrics(db);
    const outbox = { pending: 0, submitted: 0, confirmed: 0, failed };
    const messages: LedgerMessage[] = [];
    const rejected: LedgerRejection[] = [];
    for (const row of rows) {
      outbox[row.state] += 1;
      try {
        const m = decodeLedgerMessage(row.payload);
        if (m.id !== row.msgId) {
          rejected.push({ ref: row.msgId, reason: `payload id ${m.id} differs from the outbox key` });
          continue;
        }
        messages.push(m);
      } catch (e) {
        rejected.push({ ref: row.msgId, reason: e instanceof Error ? e.message.slice(0, 200) : String(e) });
      }
    }
    return { from: "outbox", messages, rejected, outbox };
  };
}

/** Mirror topic-message records (`/api/v1/topics/{id}/messages` items), replayed with core replayLedger. */
export function topicLedger(records: readonly unknown[]): LedgerSource {
  return () => {
    const r = replayLedger(records);
    return Promise.resolve({
      from: "topic",
      messages: r.entries.filter((e) => e.duplicateOf === null).map((e) => e.message),
      rejected: r.rejected.map((x) => ({
        ref: x.sequence === null ? null : String(x.sequence),
        reason: x.reason,
      })),
    });
  };
}

/** Archived snapshots, plus the archive digest of a period (what the `snapshot` message anchors). */
export interface MetricsSnapshotSource extends SnapshotSource {
  digest?(period: number): string | undefined;
}

export function archiveMetricsSnapshots(archive: FileArchive): MetricsSnapshotSource {
  return {
    ...archiveSnapshots(archive),
    digest: (p) => (archive.has(p) ? archive.manifest(p).sha256 : undefined),
  };
}

/** The private aggregates (packages/db metrics-store.ts). */
export interface MetricsStore {
  clientMix(): Promise<ClientMix>;
  proposalStats(from: number, to: number): Promise<ProposalStats>;
  executedMoves(from: number, to: number): Promise<ExecutedMoves>;
  feeCohort(to: number): Promise<FeeCohort>;
  costTotals(from: number, to: number): Promise<CostTotal[]>;
  removedNodeStake(): Promise<LatestRemovedStake | undefined>;
}

export function dbMetricsStore(db: Db): MetricsStore {
  return {
    clientMix: () => clientMix(db),
    proposalStats: (from, to) => proposalStats(db, from, to),
    executedMoves: (from, to) => executedMoves(db, from, to),
    feeCohort: (to) => feeCohort(db, to),
    costTotals: (from, to) => costTotals(db, from, to),
    removedNodeStake: () => latestRemovedNodeStake(db),
  };
}

export interface WeeklyMetricsDeps {
  ledger: LedgerSource;
  snapshots: MetricsSnapshotSource;
  /** Without it the "db" sections are null and cost per client is not computed. */
  store?: MetricsStore;
  now?: () => Date;
}

export interface WeeklyMetricsOptions {
  /** Last period of the week. Default: the last complete period (yesterday UTC). */
  weekEnding?: number;
  /** Also write the JSON report here. */
  out?: string;
}

export class WeeklyMetricsError extends Error {
  override name = "WeeklyMetricsError";
}

// ---------------------------------------------------------------------------------------------------
// Report
// ---------------------------------------------------------------------------------------------------

export interface PeriodRange {
  from: number;
  to: number;
  fromDate: string;
  toDate: string;
}

export interface LedgerWeek {
  source: "ledger";
  hbarMoved: {
    /** move_executed messages of the week. */
    moves: number;
    /** Of those, matched to a published `decision` (its stake `b`). */
    matched: number;
    unmatched: number;
    /** Σ decision.b over the matched moves. */
    tinybar: bigint;
  };
  realisedExtraReward: {
    assessments: number;
    /** Σ fee_assessed.extra: realised reward above staying put, over each assessment's periods. */
    extra: bigint;
    forfeitNet: bigint;
    /** Σ max(0, extra − forfeitNet): what the fee is charged on. */
    basis: bigint;
    /** Σ extra of every assessment up to the end of the week. */
    cumulativeExtra: bigint;
  };
  fees: {
    assessed: { assessments: number; zeroFee: number; fee: bigint };
    /** pnlForPeriod over the week: fee_collected and refunds (correction.amt). */
    collected: { pulls: number; fee: bigint; refunds: bigint; net: bigint };
    /**
     * Cohort to the end of the week: every positive assessment so far, and what was collected against
     * it (fee_collected citing it in `asm`, less refunds of those collections).
     */
    collectionRate: {
      assessments: number;
      assessed: bigint;
      collected: bigint;
      outstanding: bigint;
      pct: string | null;
    };
  };
  allowances: {
    granted: number;
    changed: number;
    revocations: number;
    /** Holders with a live allowance (cap > 0) at the end of the week. */
    activeAtEnd: number;
    /**
     * Monthly churn over the 30 periods ending with the week: holders live at the window's start
     * whose allowance was revoked within it, over those live at the start.
     */
    monthlyChurn: { from: number; to: number; activeAtStart: number; revoked: number; pct: string | null };
  };
  proposals: {
    /** `decision` messages of the week plus the counts of its `decision_set` messages. */
    decisions: number;
    inSets: number;
    /** Individually published decisions followed by a matching move_executed (any later period). */
    accepted: number;
    acceptancePct: string | null;
    movesExecuted: number;
  };
  pnl: {
    rev: bigint;
    cost: bigint;
    costUsdMicros: bigint;
    net: bigint;
    capital: bigint;
    cumRev: bigint;
    cumCost: bigint;
    cumNet: bigint;
    daily: { pd: number; rev: bigint; cost: bigint; net: bigint }[];
  };
  /** Exit criterion 1: every period has `snapshot` and `pnl_daily`, and both check out. */
  coverage: {
    snapshotPublished: number;
    snapshotMatchesArchive: number;
    pnlDailyPublished: number;
    pnlDailyMatches: number;
    problems: { pd: number; text: string }[];
  };
}

export interface BufferBreachWeek {
  source: "ledger+snapshot";
  /** Executed moves of the week checked against snapshot pd + 1. */
  checked: number;
  /** Moves whose snapshot pd + 1 is not archived yet. */
  notScored: number;
  breaches: number;
  byOutcome: Record<ShadowOutcome, number>;
  /** β used: the latest `algo` message's bufferBps at or before each move, else wf-v1's default. */
  bufferBps: number[];
}

export interface NetworkHealthDay {
  pd: number;
  date: string;
  archived: boolean;
  liveNodes: number | null;
  overCapNodes: number | null;
  /** Σ max(0, stake_rewarded − max_stake) over live nodes at the start of the period, tinybar. */
  overCapExcess: bigint | null;
}

export interface NetworkHealthWeek {
  source: "snapshot";
  series: NetworkHealthDay[];
  /** The week's last archived day, or null when none is. */
  latest: NetworkHealthDay | null;
  /** Stake on removed node IDs in the newest stored account crawl (a mirror scan kept in the db). */
  removedNodeStake: {
    source: "db";
    scanId: string;
    scannedAt: string;
    period: number;
    nodes: number;
    accounts: PublicCount;
    tinybar: bigint;
  } | null;
}

export interface PrivateWeek {
  source: "db";
  clients: {
    total: PublicCount;
    byTier: Record<string, PublicCount>;
    byStatus: Record<string, PublicCount>;
    /** Non-offboarded clients by the segment of their account in the newest crawl ("unscanned": not in it). */
    scanId: string | null;
    bySegment: Record<string, PublicCount>;
    bySegmentTier: Record<string, PublicCount>;
  };
  proposals: {
    byState: Record<string, PublicCount>;
    /** executed / (executed + expired + rejected + failed); null under 5 closed proposals. */
    acceptancePct: string | null;
    timeToSign: {
      samples: PublicCount;
      medianPeriods: number | null;
      medianSeconds: number | null;
      p90Seconds: number | null;
    };
  };
  /** Cross-check of the ledger's HBAR moved: successful executions confirmed in the week. */
  executedMoves: { moves: PublicCount; tinybar: bigint | null; byPath: Record<string, PublicCount> };
  /** Cross-check of the ledger's collection rate, including assessments not yet on the ledger. */
  feeCohort: {
    assessments: PublicCount;
    assessed: bigint | null;
    collected: bigint | null;
    pct: string | null;
    pendingPulls: number;
    failedPulls: number;
  };
  /** Cross-check of the ledger's costs: the costs table for the week. */
  costs: { kind: string; currency: string; entries: number; amount: bigint }[];
}

export interface CostPerClient {
  source: "ledger+db";
  /** Active clients (clients.status = active) now. */
  activeClients: PublicCount;
  /** The week's ledger tinybar cost / active clients; null under 5 active clients. */
  tinybar: bigint | null;
  usdMicros: bigint | null;
}

export interface WeeklyMetricsReport {
  kind: "restaker.weekly-metrics";
  version: 1;
  generatedAt: string;
  week: PeriodRange;
  previousWeek: PeriodRange | null;
  inputs: {
    ledger: {
      from: LedgerInput["from"];
      messages: number;
      rejected: number;
      rejections: LedgerRejection[];
      outbox: LedgerInput["outbox"] | null;
    };
    /** Archived periods read (the week, the week before, and pd + 1 / pd + 2 of the moves). */
    snapshotsArchived: number[];
    db: boolean;
  };
  ledger: LedgerWeek;
  bufferBreaches: BufferBreachWeek;
  networkHealth: NetworkHealthWeek;
  private: PrivateWeek | null;
  costPerClient: CostPerClient | null;
  /** This week − previous week, for the headline figures; null without a previous week. */
  deltas: Record<string, string> | null;
  definitions: Record<string, string>;
}

export const DEFINITIONS: Record<string, string> = {
  "ledger.hbarMoved":
    "Σ decision.b of the week's move_executed messages, each matched to the latest decision for the same holder and target node at or before the move's period. Unmatched moves (decision not published individually) are counted, not valued. Source: ledger.",
  "ledger.realisedExtraReward":
    "Σ fee_assessed.extra (realised reward above the old node's published rate) of assessments published in the week; basis = Σ max(0, extra − forfeitNet). Source: ledger.",
  "ledger.fees":
    "Assessed: Σ fee_assessed.fee published in the week. Collected: Σ fee_collected.fee less refunds (correction.amt), by core pnlForPeriod. Collection rate: collected / assessed over every positive assessment to the week's end. Source: ledger.",
  "ledger.allowances":
    "Allowance messages by state in the week. Monthly churn: of holders with a live allowance (cap > 0) at the start of the 30 periods ending with the week, the share revoked within them. Source: ledger.",
  "ledger.proposals":
    "Decisions published in the week (individual decision messages plus decision_set counts); accepted = an individual decision followed by a move_executed for the same holder and target. Source: ledger.",
  "ledger.pnl":
    "core pnlForPeriod per period of the week: rev = fees collected − refunds, cost = tinybar costs, net = rev − cost; USD-micro costs apart, never converted; capital never revenue. Source: ledger.",
  "ledger.coverage":
    "Per period: a snapshot message whose sha equals the archive digest, and a pnl_daily message equal to the recomputed P&L. Source: ledger+snapshot.",
  bufferBreaches:
    "Each move_executed of the week against snapshot pd + 1 (core shadow check, actual mode): the target's stake_rewarded above max_stake × (1 − β) (buffer), above max_stake (over-cap), or the target gone (removed). Source: ledger+snapshot.",
  "networkHealth.overCapExcess":
    "Σ max(0, stake_rewarded − max_stake) over the live nodes of each archived snapshot. Source: snapshot.",
  "networkHealth.removedNodeStake":
    "Σ balance of accounts staked to node IDs absent from the snapshot (not declining reward), from the newest stored account crawl. Source: db (a mirror scan).",
  private:
    "Clients by tier, status and crawl segment; proposals of the week by state; acceptance = executed / closed; time to sign = proposal creation (audit log) to the move transaction's valid start, Restaker-built moves only. Counts 1–4 shown as <5. Source: db.",
  costPerClient: "The week's ledger tinybar (and USD-micro) costs / active clients. Source: ledger+db.",
};

// ---------------------------------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------------------------------

const range = (to: number): PeriodRange => ({
  from: to - (WEEK_PERIODS - 1),
  to,
  fromDate: periodDate(to - (WEEK_PERIODS - 1)),
  toDate: periodDate(to),
});
const within = (pd: number, r: { from: number; to: number }) => pd >= r.from && pd <= r.to;
const days = (r: { from: number; to: number }) =>
  Array.from({ length: r.to - r.from + 1 }, (_, i) => r.from + i);
const big = (s: string) => BigInt(s);
const max0 = (x: bigint) => (x > 0n ? x : 0n);

/** n / d as a percentage with two decimals (rounded half up), or null when d is 0. */
export function pct(n: bigint, d: bigint): string | null {
  if (d <= 0n) return null;
  const q = (n * 20_000n + d) / (2n * d);
  const neg = q < 0n;
  const s = (neg ? -q : q).toString().padStart(3, "0");
  return `${neg ? "-" : ""}${s.slice(0, -2)}.${s.slice(-2)}`;
}

/** Small-cell suppression over one split (see the file comment). */
export function suppressCounts(cells: Readonly<Record<string, number>>): Record<string, PublicCount> {
  const out: Record<string, PublicCount> = {};
  const small: string[] = [];
  for (const [k, n] of Object.entries(cells)) {
    if (n > 0 && n < MIN_PUBLIC_COUNT) {
      out[k] = "<5";
      small.push(k);
    } else out[k] = n;
  }
  if (small.length === 1) {
    // One "<5" next to published cells and a published total: hide the smallest other non-zero cell.
    const other = Object.entries(out)
      .filter((e): e is [string, number] => typeof e[1] === "number" && e[1] > 0)
      .sort((a, b) => a[1] - b[1] || a[0].localeCompare(b[0]))[0];
    if (other) out[other[0]] = "hidden";
  }
  return out;
}

export const publicCount = (n: number): PublicCount => (n > 0 && n < MIN_PUBLIC_COUNT ? "<5" : n);

/** Nearest-rank percentile of sorted numbers. */
function percentile(sorted: readonly number[], p: number): number | null {
  if (sorted.length === 0) return null;
  const i = Math.ceil((p / 100) * sorted.length) - 1;
  return sorted[Math.min(Math.max(i, 0), sorted.length - 1)] ?? null;
}

/** Messages grouped by type, each id once, in input order. */
class LedgerIndex {
  readonly all: LedgerMessage[];
  private readonly byType = new Map<LedgerMessage["t"], LedgerMessage[]>();

  constructor(messages: readonly LedgerMessage[]) {
    const seen = new Set<string>();
    this.all = [];
    for (const m of messages) {
      if (seen.has(m.id)) continue;
      seen.add(m.id);
      this.all.push(m);
      const list = this.byType.get(m.t) ?? [];
      list.push(m);
      this.byType.set(m.t, list);
    }
  }

  of<T extends LedgerMessage["t"]>(t: T): Msg<T>[] {
    return (this.byType.get(t) ?? []) as Msg<T>[];
  }
}

const byPdTs = (a: LedgerMessage, b: LedgerMessage) =>
  a.pd - b.pd || a.ts.localeCompare(b.ts) || a.id.localeCompare(b.id);

/** The latest decision for the same holder and target at or before the move's period. */
function decisionFor(
  move: Msg<"move_executed">,
  decisions: ReadonlyMap<string, readonly Msg<"decision">[]>,
): Msg<"decision"> | undefined {
  const list = decisions.get(move.c) ?? [];
  let found: Msg<"decision"> | undefined;
  for (const d of list) if (d.to === move.to && d.pd <= move.pd) found = d;
  return found;
}

function decisionsByHolder(ix: LedgerIndex): Map<string, Msg<"decision">[]> {
  const map = new Map<string, Msg<"decision">[]>();
  for (const d of [...ix.of("decision")].sort(byPdTs)) {
    const list = map.get(d.c) ?? [];
    list.push(d);
    map.set(d.c, list);
  }
  return map;
}

/** The β in force at period pd: the latest `algo` message at or before it, else wf-v1's. */
function paramsAt(ix: LedgerIndex, pd: number): AllocatorParams {
  let bufferBps: bigint | undefined;
  for (const a of [...ix.of("algo")].sort(byPdTs)) {
    if (a.pd > pd) break;
    const b = a.params["bufferBps"];
    if (b !== undefined && /^\d+$/.test(String(b))) bufferBps = BigInt(String(b));
  }
  return bufferBps === undefined ? WF_V1_PARAMS : { ...WF_V1_PARAMS, bufferBps };
}

// ---------------------------------------------------------------------------------------------------
// Ledger metrics
// ---------------------------------------------------------------------------------------------------

function ledgerWeek(
  ix: LedgerIndex,
  week: PeriodRange,
  digest: (pd: number) => string | undefined,
): LedgerWeek {
  const decisions = decisionsByHolder(ix);
  const moves = ix.of("move_executed");
  const movesInWeek = moves.filter((m) => within(m.pd, week));

  // HBAR moved
  let movedTinybar = 0n;
  let matched = 0;
  for (const m of movesInWeek) {
    const d = decisionFor(m, decisions);
    if (!d) continue;
    matched += 1;
    movedTinybar += big(d.b);
  }

  // Realised extra reward and fees assessed
  const assessed = ix.of("fee_assessed");
  const assessedInWeek = assessed.filter((a) => within(a.pd, week));
  const sumOf = <T>(xs: readonly T[], f: (x: T) => bigint) => xs.reduce((s, x) => s + f(x), 0n);
  const extra = sumOf(assessedInWeek, (a) => big(a.extra));
  const forfeitNet = sumOf(assessedInWeek, (a) => big(a.forfeitNet));
  const basis = sumOf(assessedInWeek, (a) => max0(big(a.extra) - big(a.forfeitNet)));
  const cumulativeExtra = sumOf(
    assessed.filter((a) => a.pd <= week.to),
    (a) => big(a.extra),
  );

  // P&L, by core pnlForPeriod
  const daily: PnlDaily[] = days(week).map((pd) => pnlForPeriod(ix.all, pd));
  const last = daily[daily.length - 1];
  const collectedInWeek = ix.of("fee_collected").filter((c) => within(c.pd, week));

  // Collection rate: cohort of positive assessments to the week's end
  const cohort = new Map(
    assessed.filter((a) => a.pd <= week.to && big(a.fee) > 0n).map((a) => [a.id, big(a.fee)] as const),
  );
  const cohortAssessed = [...cohort.values()].reduce((s, x) => s + x, 0n);
  const cohortPulls = ix.of("fee_collected").filter((c) => c.pd <= week.to && cohort.has(c.asm));
  const pullIds = new Set(cohortPulls.map((c) => c.id));
  const cohortRefunds = sumOf(
    ix.of("correction").filter((c) => c.pd <= week.to && pullIds.has(c.ref)),
    (c) => (c.amt === undefined ? 0n : big(c.amt)),
  );
  const cohortCollected = sumOf(cohortPulls, (c) => big(c.fee)) - cohortRefunds;

  // Allowances
  const allowances = [...ix.of("allowance")].sort(byPdTs);
  const inWeek = allowances.filter((a) => within(a.pd, week));
  const count = (s: Msg<"allowance">["state"]) => inWeek.filter((a) => a.state === s).length;
  const liveAt = (pd: number) => {
    const state = new Map<string, boolean>();
    for (const a of allowances) {
      if (a.pd > pd) break;
      state.set(a.c, a.state !== "revoked" && big(a.cap) > 0n);
    }
    return new Set([...state].filter(([, live]) => live).map(([c]) => c));
  };
  const churnFrom = week.to - (CHURN_WINDOW_PERIODS - 1);
  const activeAtStart = liveAt(churnFrom - 1);
  const revokedHolders = new Set(
    allowances
      .filter((a) => a.state === "revoked" && within(a.pd, { from: churnFrom, to: week.to }))
      .map((a) => a.c)
      .filter((c) => activeAtStart.has(c)),
  );

  // Proposals on the ledger
  const decided = ix.of("decision").filter((d) => within(d.pd, week));
  const inSets = ix
    .of("decision_set")
    .filter((s) => within(s.pd, week))
    .reduce((n, s) => n + s.count, 0);
  const accepted = decided.filter((d) =>
    moves.some((m) => m.c === d.c && m.to === d.to && m.pd >= d.pd),
  ).length;

  // Coverage of the week's periods
  const problems: { pd: number; text: string }[] = [];
  let snapshotPublished = 0;
  let snapshotMatchesArchive = 0;
  let pnlDailyPublished = 0;
  let pnlDailyMatches = 0;
  const snapshots = new Map(ix.of("snapshot").map((s) => [s.pd, s]));
  const pnls = new Map(ix.of("pnl_daily").map((p) => [p.pd, p]));
  for (const p of daily) {
    const s = snapshots.get(p.pd);
    if (!s) problems.push({ pd: p.pd, text: "no snapshot message" });
    else {
      snapshotPublished += 1;
      const d = digest(p.pd);
      if (d === undefined)
        problems.push({ pd: p.pd, text: "snapshot message but the period is not archived" });
      else if (d !== s.sha) problems.push({ pd: p.pd, text: `snapshot sha ${s.sha} ≠ archive digest ${d}` });
      else snapshotMatchesArchive += 1;
    }
    const published = pnls.get(p.pd);
    if (!published) problems.push({ pd: p.pd, text: "no pnl_daily message" });
    else {
      pnlDailyPublished += 1;
      const fields = { rev: p.rev, cost: p.cost, net: p.net, cumRev: p.cumRev, cumCost: p.cumCost };
      const differs = Object.entries(fields).filter(
        ([k, v]) => big(published[k as keyof typeof fields]) !== v,
      );
      if (differs.length === 0) pnlDailyMatches += 1;
      else
        problems.push({
          pd: p.pd,
          text: `pnl_daily differs from the replay in ${differs.map(([k]) => k).join(", ")}`,
        });
    }
  }

  return {
    source: "ledger",
    hbarMoved: {
      moves: movesInWeek.length,
      matched,
      unmatched: movesInWeek.length - matched,
      tinybar: movedTinybar,
    },
    realisedExtraReward: { assessments: assessedInWeek.length, extra, forfeitNet, basis, cumulativeExtra },
    fees: {
      assessed: {
        assessments: assessedInWeek.length,
        zeroFee: assessedInWeek.filter((a) => big(a.fee) === 0n).length,
        fee: sumOf(assessedInWeek, (a) => big(a.fee)),
      },
      collected: {
        pulls: collectedInWeek.length,
        fee: sumOf(daily, (d) => d.feesCollected),
        refunds: sumOf(daily, (d) => d.refunds),
        net: sumOf(daily, (d) => d.rev),
      },
      collectionRate: {
        assessments: cohort.size,
        assessed: cohortAssessed,
        collected: cohortCollected,
        outstanding: cohortAssessed - cohortCollected,
        pct: pct(cohortCollected, cohortAssessed),
      },
    },
    allowances: {
      granted: count("granted"),
      changed: count("changed"),
      revocations: count("revoked"),
      activeAtEnd: liveAt(week.to).size,
      monthlyChurn: {
        from: churnFrom,
        to: week.to,
        activeAtStart: activeAtStart.size,
        revoked: revokedHolders.size,
        pct: pct(BigInt(revokedHolders.size), BigInt(activeAtStart.size)),
      },
    },
    proposals: {
      decisions: decided.length + inSets,
      inSets,
      accepted,
      acceptancePct: pct(BigInt(accepted), BigInt(decided.length)),
      movesExecuted: movesInWeek.length,
    },
    pnl: {
      rev: sumOf(daily, (d) => d.rev),
      cost: sumOf(daily, (d) => d.cost),
      costUsdMicros: sumOf(daily, (d) => d.costs.usdMicros),
      net: sumOf(daily, (d) => d.net),
      capital: sumOf(daily, (d) => d.capital),
      cumRev: last?.cumRev ?? 0n,
      cumCost: last?.cumCost ?? 0n,
      cumNet: (last?.cumRev ?? 0n) - (last?.cumCost ?? 0n),
      daily: daily.map((d) => ({ pd: d.pd, rev: d.rev, cost: d.cost, net: d.net })),
    },
    coverage: { snapshotPublished, snapshotMatchesArchive, pnlDailyPublished, pnlDailyMatches, problems },
  };
}

// ---------------------------------------------------------------------------------------------------
// Buffer breaches and network health
// ---------------------------------------------------------------------------------------------------

type LoadSnapshot = (pd: number) => Snapshot | undefined;

function bufferBreaches(ix: LedgerIndex, week: PeriodRange, load: LoadSnapshot): BufferBreachWeek {
  const byOutcome: Record<ShadowOutcome, number> = { ok: 0, buffer: 0, "over-cap": 0, removed: 0 };
  const buffers = new Set<number>();
  let notScored = 0;
  const moves = ix.of("move_executed").filter((m) => within(m.pd, week));
  for (const pd of days(week)) {
    const own = moves.filter((m) => m.pd === pd);
    if (own.length === 0) continue;
    const next = load(pd + 1);
    if (!next) {
      notScored += own.length;
      continue;
    }
    const params = paramsAt(ix, pd);
    buffers.add(Number(params.bufferBps));
    // Executed moves are already in the mirror's numbers: actual mode overlays nothing.
    const proposals: ShadowProposal[] = own.map((m) => ({
      id: m.id,
      pd,
      accountId: m.c,
      fromNode: m.from < 0 ? null : m.from,
      toNode: m.to,
      stake: 0n,
      rFrom: 0n,
      rTo: 0n,
      gainDay: 0n,
      forfeit: 0n,
      state: "executed",
    }));
    const day = checkShadowPeriod({
      period: pd,
      proposals,
      next,
      after: load(pd + 2),
      mode: "actual",
      params,
    });
    for (const o of Object.keys(byOutcome) as ShadowOutcome[]) byOutcome[o] += day.byOutcome[o];
  }
  const checked = moves.length - notScored;
  return {
    source: "ledger+snapshot",
    checked,
    notScored,
    breaches: checked - byOutcome.ok,
    byOutcome,
    bufferBps: [...buffers].sort((a, b) => a - b),
  };
}

function healthDay(pd: number, s: Snapshot | undefined): NetworkHealthDay {
  if (!s)
    return {
      pd,
      date: periodDate(pd),
      archived: false,
      liveNodes: null,
      overCapNodes: null,
      overCapExcess: null,
    };
  let excess = 0n;
  let overCap = 0;
  for (const n of s.nodes) {
    const over = n.stakeRewarded - n.maxStake;
    if (over > 0n) {
      excess += over;
      overCap += 1;
    }
  }
  return {
    pd,
    date: periodDate(pd),
    archived: true,
    liveNodes: s.nodes.length,
    overCapNodes: overCap,
    overCapExcess: excess,
  };
}

// ---------------------------------------------------------------------------------------------------
// Private (db) metrics
// ---------------------------------------------------------------------------------------------------

const CLOSED = new Set(["executed", "expired", "rejected", "failed"]);

function privateWeek(
  mix: ClientMix,
  stats: ProposalStats,
  moves: ExecutedMoves,
  fees: FeeCohort,
  costs: CostTotal[],
): PrivateWeek {
  const tally = (pairs: readonly (readonly [string, number])[]) => {
    const out: Record<string, number> = {};
    for (const [k, n] of pairs) out[k] = (out[k] ?? 0) + n;
    return out;
  };
  const total = mix.byTierStatus.reduce((n, r) => n + r.clients, 0);
  const segment = (s: string | null) => s ?? "unscanned";

  const byState = tally(stats.byState.map((r) => [r.state, r.proposals]));
  const closed = Object.entries(byState)
    .filter(([s]) => CLOSED.has(s))
    .reduce((n, [, c]) => n + c, 0);
  const executed = byState["executed"] ?? 0;

  const signed = stats.signing;
  const lags = signed.map((s) => s.lagPeriods).sort((a, b) => a - b);
  const secs = signed
    .map((s) => s.signSeconds)
    .filter((s): s is number => s !== null)
    .sort((a, b) => a - b);
  const enough = signed.length >= MIN_PUBLIC_COUNT;
  const enoughSecs = secs.length >= MIN_PUBLIC_COUNT;

  const movesTotal = moves.byPath.reduce((n, r) => n + r.moves, 0);
  const movedStake = moves.byPath.reduce((s, r) => s + r.stake, 0n);
  const feesOk = fees.assessments >= MIN_PUBLIC_COUNT;

  return {
    source: "db",
    clients: {
      total: publicCount(total),
      byTier: suppressCounts(tally(mix.byTierStatus.map((r) => [r.tier, r.clients]))),
      byStatus: suppressCounts(tally(mix.byTierStatus.map((r) => [r.status, r.clients]))),
      scanId: mix.scanId?.toString() ?? null,
      bySegment: suppressCounts(tally(mix.bySegmentTier.map((r) => [segment(r.segment), r.clients]))),
      bySegmentTier: suppressCounts(
        tally(mix.bySegmentTier.map((r) => [`${segment(r.segment)}/${r.tier}`, r.clients])),
      ),
    },
    proposals: {
      byState: suppressCounts(byState),
      acceptancePct: closed >= MIN_PUBLIC_COUNT ? pct(BigInt(executed), BigInt(closed)) : null,
      timeToSign: {
        samples: publicCount(signed.length),
        medianPeriods: enough ? percentile(lags, 50) : null,
        medianSeconds: enoughSecs ? percentile(secs, 50) : null,
        p90Seconds: enoughSecs ? percentile(secs, 90) : null,
      },
    },
    executedMoves: {
      moves: publicCount(movesTotal),
      tinybar: movesTotal >= MIN_PUBLIC_COUNT || movesTotal === 0 ? movedStake : null,
      byPath: suppressCounts(tally(moves.byPath.map((r) => [r.path, r.moves]))),
    },
    feeCohort: {
      assessments: publicCount(fees.assessments),
      assessed: feesOk ? fees.assessedFee : null,
      collected: feesOk ? fees.collectedFee : null,
      pct: feesOk ? pct(fees.collectedFee, fees.assessedFee) : null,
      pendingPulls: fees.pending,
      failedPulls: fees.failed,
    },
    costs: costs.map((c) => ({ kind: c.kind, currency: c.currency, entries: c.entries, amount: c.amount })),
  };
}

// ---------------------------------------------------------------------------------------------------
// The job
// ---------------------------------------------------------------------------------------------------

function deltas(
  cur: { l: LedgerWeek; b: BufferBreachWeek; h: NetworkHealthWeek },
  prev: { l: LedgerWeek; b: BufferBreachWeek; h: NetworkHealthWeek },
): Record<string, string> {
  const pairs: [string, bigint | number | null, bigint | number | null][] = [
    ["ledger.hbarMoved.tinybar", cur.l.hbarMoved.tinybar, prev.l.hbarMoved.tinybar],
    ["ledger.hbarMoved.moves", cur.l.hbarMoved.moves, prev.l.hbarMoved.moves],
    ["ledger.realisedExtraReward.extra", cur.l.realisedExtraReward.extra, prev.l.realisedExtraReward.extra],
    ["ledger.fees.assessed.fee", cur.l.fees.assessed.fee, prev.l.fees.assessed.fee],
    ["ledger.fees.collected.net", cur.l.fees.collected.net, prev.l.fees.collected.net],
    ["ledger.allowances.revocations", cur.l.allowances.revocations, prev.l.allowances.revocations],
    ["ledger.allowances.activeAtEnd", cur.l.allowances.activeAtEnd, prev.l.allowances.activeAtEnd],
    ["ledger.proposals.decisions", cur.l.proposals.decisions, prev.l.proposals.decisions],
    ["ledger.pnl.rev", cur.l.pnl.rev, prev.l.pnl.rev],
    ["ledger.pnl.cost", cur.l.pnl.cost, prev.l.pnl.cost],
    ["ledger.pnl.net", cur.l.pnl.net, prev.l.pnl.net],
    ["bufferBreaches.breaches", cur.b.breaches, prev.b.breaches],
    [
      "networkHealth.latest.overCapExcess",
      cur.h.latest?.overCapExcess ?? null,
      prev.h.latest?.overCapExcess ?? null,
    ],
  ];
  const out: Record<string, string> = {};
  for (const [k, a, b] of pairs) {
    if (a === null || b === null) continue;
    out[k] = (BigInt(a) - BigInt(b)).toString();
  }
  return out;
}

/** The `weekly-metrics` job: builds (and optionally writes) the report for one week. */
export async function runWeeklyMetrics(
  deps: WeeklyMetricsDeps,
  opts: WeeklyMetricsOptions = {},
): Promise<WeeklyMetricsReport> {
  const now = (deps.now ?? (() => new Date()))();
  const end = opts.weekEnding ?? periodOf(Math.floor(now.getTime() / 1000)) - 1;
  if (!Number.isInteger(end) || end < WEEK_PERIODS) throw new WeeklyMetricsError(`bad week ending ${end}`);
  const week = range(end);
  const prevRange = range(end - WEEK_PERIODS);

  const ledger = await deps.ledger();
  const ix = new LedgerIndex(ledger.messages);

  const cache = new Map<number, Snapshot | undefined>();
  const load: LoadSnapshot = (p) => {
    if (!cache.has(p)) cache.set(p, deps.snapshots.load(p));
    return cache.get(p);
  };
  const digest = (p: number) => deps.snapshots.digest?.(p);

  const health = async (r: PeriodRange, withScan: boolean): Promise<NetworkHealthWeek> => {
    const series = days(r).map((pd) => healthDay(pd, load(pd)));
    const scan = withScan && deps.store ? await deps.store.removedNodeStake() : undefined;
    const scannedSeconds = scan ? Number(scan.scanId) : 0;
    return {
      source: "snapshot",
      series,
      latest: [...series].reverse().find((d) => d.archived) ?? null,
      removedNodeStake: scan
        ? {
            source: "db",
            scanId: scan.scanId.toString(),
            scannedAt: new Date(scannedSeconds * 1000).toISOString(),
            period: periodOf(scannedSeconds),
            nodes: scan.nodes,
            accounts: publicCount(scan.accounts),
            tinybar: scan.balance,
          }
        : null,
    };
  };

  const cur = {
    l: ledgerWeek(ix, week, digest),
    b: bufferBreaches(ix, week, load),
    h: await health(week, true),
  };
  const archived = deps.snapshots.periods();
  const prevAvailable =
    ix.all.some((m) => m.pd <= prevRange.to) || archived.some((p) => within(p, prevRange));
  const prev = prevAvailable
    ? {
        l: ledgerWeek(ix, prevRange, digest),
        b: bufferBreaches(ix, prevRange, load),
        h: await health(prevRange, false),
      }
    : null;

  let priv: PrivateWeek | null = null;
  let costPerClient: CostPerClient | null = null;
  if (deps.store) {
    const s = deps.store;
    const [mix, stats, moves, fees, costs] = await Promise.all([
      s.clientMix(),
      s.proposalStats(week.from, week.to),
      s.executedMoves(week.from, week.to),
      s.feeCohort(week.to),
      s.costTotals(week.from, week.to),
    ]);
    priv = privateWeek(mix, stats, moves, fees, costs);
    const active = mix.byTierStatus.filter((r) => r.status === "active").reduce((n, r) => n + r.clients, 0);
    const ok = active >= MIN_PUBLIC_COUNT;
    costPerClient = {
      source: "ledger+db",
      activeClients: publicCount(active),
      tinybar: ok ? cur.l.pnl.cost / BigInt(active) : null,
      usdMicros: ok ? cur.l.pnl.costUsdMicros / BigInt(active) : null,
    };
  }

  const report: WeeklyMetricsReport = {
    kind: "restaker.weekly-metrics",
    version: 1,
    generatedAt: now.toISOString(),
    week,
    previousWeek: prev ? prevRange : null,
    inputs: {
      ledger: {
        from: ledger.from,
        messages: ix.all.length,
        rejected: ledger.rejected.length,
        rejections: ledger.rejected.slice(0, 20),
        outbox: ledger.outbox ?? null,
      },
      snapshotsArchived: [...cache]
        .filter(([, s]) => s !== undefined)
        .map(([p]) => p)
        .sort((a, b) => a - b),
      db: deps.store !== undefined,
    },
    ledger: cur.l,
    bufferBreaches: cur.b,
    networkHealth: cur.h,
    private: priv,
    costPerClient,
    deltas: prev ? deltas(cur, prev) : null,
    definitions: DEFINITIONS,
  };
  if (opts.out !== undefined) writeWeeklyMetrics(opts.out, report);
  return report;
}

/** JSON with bigints as decimal strings. */
export function weeklyMetricsJson(report: WeeklyMetricsReport): string {
  return JSON.stringify(report, (_k, v: unknown) => (typeof v === "bigint" ? v.toString() : v), 2);
}

export function writeWeeklyMetrics(path: string, report: WeeklyMetricsReport): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${weeklyMetricsJson(report)}\n`);
}

const hbar = (t: bigint | null | undefined) =>
  t === null || t === undefined ? "n/a" : `${formatHbar(t)} HBAR`;

/** A short human summary for the terminal. */
export function formatWeeklyMetrics(r: WeeklyMetricsReport): string {
  const l = r.ledger;
  const lines = [
    `weekly-metrics ${r.week.fromDate}..${r.week.toDate} (periods ${r.week.from}..${r.week.to}); ledger from ${r.inputs.ledger.from}: ${r.inputs.ledger.messages} message(s), ${r.inputs.ledger.rejected} rejected`,
    `HBAR moved ${hbar(l.hbarMoved.tinybar)} in ${l.hbarMoved.moves} move(s) (${l.hbarMoved.unmatched} without a published decision)`,
    `realised extra reward ${hbar(l.realisedExtraReward.extra)} (${l.realisedExtraReward.assessments} assessment(s)); cumulative ${hbar(l.realisedExtraReward.cumulativeExtra)}`,
    `fees assessed ${hbar(l.fees.assessed.fee)}, collected ${hbar(l.fees.collected.net)}; collection rate to date ${l.fees.collectionRate.pct ?? "n/a"}%`,
    `allowances: ${l.allowances.revocations} revoked, ${l.allowances.activeAtEnd} live; monthly churn ${l.allowances.monthlyChurn.pct ?? "n/a"}%`,
    `proposals (ledger): ${l.proposals.decisions} decision(s), acceptance ${l.proposals.acceptancePct ?? "n/a"}%`,
    `buffer breaches ${r.bufferBreaches.breaches} of ${r.bufferBreaches.checked} move(s) checked (${r.bufferBreaches.notScored} not scored yet)`,
    `P&L: rev ${hbar(l.pnl.rev)}, cost ${hbar(l.pnl.cost)} (+ ${l.pnl.costUsdMicros} USD micros), net ${hbar(l.pnl.net)}; cumulative net ${hbar(l.pnl.cumNet)}`,
    `coverage: snapshot ${l.coverage.snapshotMatchesArchive}/${WEEK_PERIODS} anchored, pnl_daily ${l.coverage.pnlDailyMatches}/${WEEK_PERIODS} matching`,
    `network: over-cap excess ${hbar(r.networkHealth.latest?.overCapExcess)} on ${r.networkHealth.latest?.overCapNodes ?? "n/a"} node(s) (pd ${r.networkHealth.latest?.pd ?? "n/a"}); removed-node stake ${hbar(r.networkHealth.removedNodeStake?.tinybar)}`,
  ];
  if (r.private) {
    const p = r.private;
    lines.push(
      `clients (db): ${p.clients.total} total; tiers ${JSON.stringify(p.clients.byTier)}; segments ${JSON.stringify(p.clients.bySegment)}`,
      `proposals (db): acceptance ${p.proposals.acceptancePct ?? "n/a"}%, median time to sign ${p.proposals.timeToSign.medianSeconds ?? "n/a"} s`,
    );
  }
  if (r.costPerClient) lines.push(`cost per active client ${hbar(r.costPerClient.tinybar)}`);
  if (r.deltas)
    lines.push(
      `week over week: ${Object.entries(r.deltas)
        .map(([k, v]) => `${k} ${v}`)
        .join(", ")}`,
    );
  return lines.join("\n");
}
