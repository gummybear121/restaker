import { and, asc, count, eq, gt, gte, inArray, isNotNull, lte, min, ne, sql, sum } from "drizzle-orm";
import { latestScanId, removedNodeStake } from "./scans.ts";
import {
  accountScans,
  auditLog,
  clients,
  costs,
  executions,
  feeAssessments,
  feeCollections,
  ledgerOutbox,
  proposals,
} from "./schema.ts";
import type { Db } from "./store.ts";

/**
 * Read-only aggregates for the weekly metrics dashboard (build plan Phase 4 task H,
 * apps/agent/src/jobs/weekly-metrics.ts). Money and count figures are recomputed there from the public
 * ledger messages; these queries supply the outbox those messages come from and the few figures that
 * only the database holds (tiers, segments of clients, time to sign), plus database-side cross-checks.
 *
 * Every query here returns aggregates: no account ID, no proposal ID, no per-client row. The job applies
 * small-cell suppression before publishing. Nothing here writes.
 */

const FEE_SUCCESS = "SUCCESS";
const FEE_PENDING = "PENDING";

// ---------------------------------------------------------------------------------------------------
// The ledger outbox
// ---------------------------------------------------------------------------------------------------

export type MetricsOutboxState = "pending" | "submitted" | "confirmed";

export interface MetricsLedgerRow {
  msgId: string;
  payload: string;
  state: MetricsOutboxState;
  topicSeq: bigint | null;
}

export interface MetricsLedgerRows {
  /** Every message that is or will be on the topic: confirmed by topic sequence, then the rest by id. */
  rows: MetricsLedgerRow[];
  /** Rows in state failed: never on the topic, so not counted. */
  failed: number;
}

/**
 * The outbox as the ledger will read once every queued message is published: confirmed, submitted and
 * pending rows (failed rows are left out and only counted).
 */
export async function ledgerOutboxForMetrics(db: Db): Promise<MetricsLedgerRows> {
  const rows = await db
    .select({
      msgId: ledgerOutbox.msgId,
      payload: ledgerOutbox.payload,
      state: ledgerOutbox.state,
      topicSeq: ledgerOutbox.topicSeq,
    })
    .from(ledgerOutbox)
    .where(ne(ledgerOutbox.state, "failed"))
    .orderBy(sql`${ledgerOutbox.topicSeq} asc nulls last`, asc(ledgerOutbox.msgId));
  const [failed] = await db.select({ n: count() }).from(ledgerOutbox).where(eq(ledgerOutbox.state, "failed"));
  return {
    rows: rows.map((r) => ({ ...r, state: r.state as MetricsOutboxState })),
    failed: failed?.n ?? 0,
  };
}

// ---------------------------------------------------------------------------------------------------
// Clients by tier, status and segment
// ---------------------------------------------------------------------------------------------------

export type ClientTier = (typeof clients.$inferSelect)["tier"];
export type ClientStatus = (typeof clients.$inferSelect)["status"];
export type ScanSegment = (typeof accountScans.$inferSelect)["segment"];

export interface ClientMix {
  byTierStatus: { tier: ClientTier; status: ClientStatus; clients: number }[];
  /** The account scan the segments come from, or null when no crawl is stored. */
  scanId: bigint | null;
  /**
   * Clients that are not offboarded, by the segment of their account in that scan and by tier.
   * segment null: the account is not in the scan (below the crawl minimum, or no scan).
   */
  bySegmentTier: { segment: ScanSegment | null; tier: ClientTier; clients: number }[];
}

export interface ClientMixOptions {
  /** The scan to read segments from. Default: the newest stored scan. */
  scanId?: bigint;
  /** Count only these accounts (a cohort). Default: every client. */
  accounts?: readonly string[];
}

/** Client counts by tier and status, and by segment and tier (non-offboarded clients). */
export async function clientMix(db: Db, opts: ClientMixOptions = {}): Promise<ClientMix> {
  if (opts.accounts !== undefined && opts.accounts.length === 0) {
    return { byTierStatus: [], scanId: opts.scanId ?? null, bySegmentTier: [] };
  }
  const cohort = opts.accounts ? inArray(clients.accountId, [...opts.accounts]) : undefined;
  const byTierStatus = await db
    .select({ tier: clients.tier, status: clients.status, clients: count() })
    .from(clients)
    .where(cohort)
    .groupBy(clients.tier, clients.status)
    .orderBy(clients.tier, clients.status);

  const scanId = opts.scanId ?? (await latestScanId(db)) ?? null;
  const live = and(ne(clients.status, "offboarded"), cohort);
  const bySegmentTier =
    scanId === null
      ? (
          await db
            .select({ tier: clients.tier, clients: count() })
            .from(clients)
            .where(live)
            .groupBy(clients.tier)
            .orderBy(clients.tier)
        ).map((r) => ({ segment: null, ...r }))
      : await db
          .select({ segment: accountScans.segment, tier: clients.tier, clients: count() })
          .from(clients)
          .leftJoin(
            accountScans,
            and(eq(accountScans.accountId, clients.accountId), eq(accountScans.scanId, scanId)),
          )
          .where(live)
          .groupBy(accountScans.segment, clients.tier)
          .orderBy(accountScans.segment, clients.tier);
  return { byTierStatus, scanId, bySegmentTier };
}

// ---------------------------------------------------------------------------------------------------
// Proposals: acceptance and time to sign
// ---------------------------------------------------------------------------------------------------

export type ProposalStateName = (typeof proposals.$inferSelect)["state"];

export interface SigningSample {
  /** executions.confirmed_pd − proposals.pd: 0 when signed the day it was proposed. */
  lagPeriods: number;
  /**
   * Seconds from the proposal's audit_log `create` entry to the valid-start time of the holder's move
   * transaction (its transaction ID), which the wallet sets when it builds the transaction to sign.
   * Null when either is missing.
   */
  signSeconds: number | null;
}

export interface ProposalStats {
  byState: { state: ProposalStateName; proposals: number }[];
  /** Executed Restaker-built moves (path direct or schedule) of these proposals, in no particular order. */
  signing: SigningSample[];
}

/** Valid-start unix seconds of a transaction ID `shard.realm.num-seconds-nanos[...]`, or null. */
export function txValidStartSeconds(txId: string): number | null {
  const m = /^\d+\.\d+\.\d+[-@](\d+)[-.](\d+)/.exec(txId);
  if (!m?.[1]) return null;
  const s = Number(m[1]);
  return Number.isSafeInteger(s) ? s : null;
}

/** Proposals of periods from..to (inclusive) by state, and the signing samples of the executed ones. */
export async function proposalStats(db: Db, from: number, to: number): Promise<ProposalStats> {
  const inRange = and(gte(proposals.pd, from), lte(proposals.pd, to));
  const byState = await db
    .select({ state: proposals.state, proposals: count() })
    .from(proposals)
    .where(inRange)
    .groupBy(proposals.state)
    .orderBy(proposals.state);

  const created = db
    .select({ entityId: auditLog.entityId, at: min(auditLog.at).as("created_at") })
    .from(auditLog)
    .where(and(eq(auditLog.entity, "proposal"), eq(auditLog.action, "create")))
    .groupBy(auditLog.entityId)
    .as("created");
  const rows = await db
    .select({
      pd: proposals.pd,
      confirmedPd: executions.confirmedPd,
      txId: executions.txId,
      createdAt: created.at,
    })
    .from(proposals)
    .innerJoin(executions, eq(executions.proposalId, proposals.id))
    .leftJoin(created, eq(created.entityId, proposals.id))
    .where(
      and(
        inRange,
        eq(proposals.state, "executed"),
        isNotNull(executions.confirmedPd),
        inArray(executions.path, ["direct", "schedule"]),
      ),
    );
  const signing = rows
    .map((r): SigningSample => {
      const start = txValidStartSeconds(r.txId);
      const createdAt = r.createdAt ? Math.floor(new Date(r.createdAt).getTime() / 1000) : null;
      return {
        lagPeriods: (r.confirmedPd ?? r.pd) - r.pd,
        signSeconds: start !== null && createdAt !== null ? start - createdAt : null,
      };
    })
    // No order tied to any proposal: sort by value.
    .sort((a, b) => a.lagPeriods - b.lagPeriods || (a.signSeconds ?? -1) - (b.signSeconds ?? -1));
  return { byState, signing };
}

// ---------------------------------------------------------------------------------------------------
// Executed moves (database cross-check of the ledger's HBAR moved)
// ---------------------------------------------------------------------------------------------------

export interface ExecutedMoves {
  byPath: { path: "direct" | "schedule" | "manual"; moves: number; stake: bigint }[];
}

/** Successful moves confirmed in periods from..to, by execution path: count and Σ proposal stake. */
export async function executedMoves(db: Db, from: number, to: number): Promise<ExecutedMoves> {
  const rows = await db
    .select({ path: executions.path, moves: count(), stake: sum(proposals.stake) })
    .from(executions)
    .innerJoin(proposals, eq(proposals.id, executions.proposalId))
    .where(
      and(
        gte(executions.confirmedPd, from),
        lte(executions.confirmedPd, to),
        eq(executions.result, "SUCCESS"),
      ),
    )
    .groupBy(executions.path)
    .orderBy(executions.path);
  return { byPath: rows.map((r) => ({ path: r.path, moves: r.moves, stake: BigInt(r.stake ?? "0") })) };
}

// ---------------------------------------------------------------------------------------------------
// Fees (database cross-check of the ledger's collection rate)
// ---------------------------------------------------------------------------------------------------

export interface FeeCohort {
  /** Assessments with a positive fee whose last charged period is ≤ the cut-off. */
  assessments: number;
  assessedFee: bigint;
  /** Of those, collected (result SUCCESS): how many and Σ amount. */
  collected: number;
  collectedFee: bigint;
  /** Pulls recorded but not yet seen on the mirror. */
  pending: number;
  /** Pulls that reached consensus and failed (amount 0, the mirror result kept). */
  failed: number;
}

/** The fee cohort up to period `to`: what was assessed and how much of it was collected. */
export async function feeCohort(
  db: Db,
  to: number,
  opts: { accounts?: readonly string[] } = {},
): Promise<FeeCohort> {
  if (opts.accounts !== undefined && opts.accounts.length === 0) {
    return { assessments: 0, assessedFee: 0n, collected: 0, collectedFee: 0n, pending: 0, failed: 0 };
  }
  const cohort = and(
    lte(feeAssessments.pdTo, to),
    gt(feeAssessments.fee, 0n),
    opts.accounts ? inArray(feeAssessments.accountId, [...opts.accounts]) : undefined,
  );
  const [assessed] = await db
    .select({ n: count(), fee: sum(feeAssessments.fee) })
    .from(feeAssessments)
    .where(cohort);
  const pulls = await db
    .select({ result: feeCollections.result, n: count(), amount: sum(feeCollections.amount) })
    .from(feeCollections)
    .innerJoin(feeAssessments, eq(feeAssessments.id, feeCollections.assessmentId))
    .where(cohort)
    .groupBy(feeCollections.result);
  let collected = 0;
  let collectedFee = 0n;
  let pending = 0;
  let failed = 0;
  for (const p of pulls) {
    if (p.result === FEE_SUCCESS) {
      collected += p.n;
      collectedFee += BigInt(p.amount ?? "0");
    } else if (p.result === FEE_PENDING) pending += p.n;
    else failed += p.n;
  }
  return {
    assessments: assessed?.n ?? 0,
    assessedFee: BigInt(assessed?.fee ?? "0"),
    collected,
    collectedFee,
    pending,
    failed,
  };
}

// ---------------------------------------------------------------------------------------------------
// Costs (database cross-check of the ledger's cost messages)
// ---------------------------------------------------------------------------------------------------

export type CostKindName = (typeof costs.$inferSelect)["kind"];
export type CurrencyName = (typeof costs.$inferSelect)["currency"];

export interface CostTotal {
  kind: CostKindName;
  currency: CurrencyName;
  entries: number;
  amount: bigint;
}

/** Recorded costs of periods from..to by kind and currency. */
export async function costTotals(db: Db, from: number, to: number): Promise<CostTotal[]> {
  const rows = await db
    .select({ kind: costs.kind, currency: costs.currency, entries: count(), amount: sum(costs.amount) })
    .from(costs)
    .where(and(gte(costs.pd, from), lte(costs.pd, to)))
    .groupBy(costs.kind, costs.currency)
    .orderBy(costs.kind, costs.currency);
  return rows.map((r) => ({ ...r, amount: BigInt(r.amount ?? "0") }));
}

// ---------------------------------------------------------------------------------------------------
// Network health: stake left on removed nodes
// ---------------------------------------------------------------------------------------------------

export interface LatestRemovedStake {
  scanId: bigint;
  /** Removed node IDs that still hold stake in the scan. */
  nodes: number;
  accounts: number;
  /** Σ balance, tinybar. */
  balance: bigint;
}

/** Stake still on removed node IDs in the newest stored scan, or undefined when none is stored. */
export async function latestRemovedNodeStake(
  db: Db,
  scanId?: bigint,
): Promise<LatestRemovedStake | undefined> {
  const id = scanId ?? (await latestScanId(db));
  if (id === undefined) return undefined;
  const rows = await removedNodeStake(db, id);
  return {
    scanId: id,
    nodes: rows.length,
    accounts: rows.reduce((n, r) => n + r.accounts, 0),
    balance: rows.reduce((s, r) => s + r.balance, 0n),
  };
}
