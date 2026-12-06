import { and, asc, desc, eq, gte, inArray, isNotNull, isNull, lte, ne, sql } from "drizzle-orm";
import {
  clients,
  costs,
  executions,
  feeAssessments,
  feeCollections,
  ledgerOutbox,
  proposals,
} from "./schema.ts";
import type { walletKind } from "./schema.ts";
import type { Db } from "./store.ts";

/**
 * Fee engine store (build plan Phase 2 task F). Every write that also publishes a ledger message
 * queues that message in the same database transaction, so a row and its message exist together or
 * not at all.
 *
 * - Assessments: fee_assessments.id is the `fee_assessed` message id, `fee_assessed:<holder>:<YYYY-MM>`,
 *   so one assessment per holder per month. A re-run with the same values is a duplicate; different
 *   values, or a second id for the same account and month (e.g. the holder's ledger name changed),
 *   are refused.
 * - Pulls: recorded under their transaction ID before the bytes are sent, with result PENDING
 *   (fee_collections has no state or time column; the valid start in the transaction ID is the pull
 *   time). The insert re-checks the spend limit inside a per-account lock: at most one allowance pull
 *   per account in the window, never above the assessed fee, one collection per assessment. The mirror
 *   record then sets the result: SUCCESS with the `fee_collected` message and the charged fee as a
 *   `hedera_fee` cost; a failed pull keeps its row (amount 0, the mirror result) so it is not retried
 *   by itself, and still books its cost; a pull that never reached consensus is dropped.
 * - Invoices (Ledger holders): a payment found on the mirror is recorded as a collection, method
 *   invoice, with its `fee_collected` message. The holder paid the network fee: no cost row.
 */

/** fee_collections.result of a pull that was recorded but is not yet seen on the mirror. */
export const FEE_PULL_PENDING = "PENDING";
export const FEE_PULL_SUCCESS = "SUCCESS";

type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

export interface LedgerRow {
  msgId: string;
  payload: string;
}

class LedgerConflict extends Error {}

/** Queues a ledger message inside `tx`; the same id with another payload aborts the transaction. */
async function enqueueIn(tx: Tx, ledger: LedgerRow): Promise<void> {
  const inserted = await tx
    .insert(ledgerOutbox)
    .values({ msgId: ledger.msgId, payload: ledger.payload })
    .onConflictDoNothing({ target: ledgerOutbox.msgId })
    .returning({ msgId: ledgerOutbox.msgId });
  if (inserted.length > 0) return;
  const [existing] = await tx
    .select({ payload: ledgerOutbox.payload })
    .from(ledgerOutbox)
    .where(eq(ledgerOutbox.msgId, ledger.msgId));
  if (existing?.payload !== ledger.payload) throw new LedgerConflict();
}

const lockAccount = (tx: Tx, accountId: string) =>
  tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`fee:${accountId}`}))`);

/** Valid-start seconds of a mirror-form transaction ID (0.0.x-seconds-nanos). */
export function feeTxSeconds(txId: string): number {
  const m = /^\d+\.\d+\.\d+-(\d+)-\d{9}$/.exec(txId);
  if (!m?.[1]) throw new Error(`not a mirror transaction ID: ${txId}`);
  return Number(m[1]);
}

const txSecondsSql = sql<number>`split_part(${feeCollections.txId}, '-', 2)::bigint`;

// ── Clients ────────────────────────────────────────────────────────────────

/** The holder's latest confirmed move, as published in its `decision` message. */
export interface FeeMove {
  proposalId: string;
  /** null when the holder was not staked to a node before the move. */
  fromNode: number | null;
  toNode: number;
  /** Period of the move's consensus (day D, forfeited); the fee horizon starts at D + 1. */
  confirmedPd: number;
  /** The decision's stake and published rates, for the projected-fee floor check. */
  stake: bigint;
  rFrom: bigint;
  rTo: bigint;
}

export interface FeeClientRow {
  accountId: string;
  walletKind: (typeof walletKind.enumValues)[number];
  optHashInLedger: boolean;
  status: "active" | "paused";
  allowanceCap: bigint | null;
  move: FeeMove | null;
}

/** Paid clients that are active or paused, each with their latest executed move (if any). */
export async function feeClients(db: Db): Promise<FeeClientRow[]> {
  const rows = await db
    .select({
      accountId: clients.accountId,
      walletKind: clients.walletKind,
      optHashInLedger: clients.optHashInLedger,
      status: clients.status,
      allowanceCap: clients.allowanceCap,
    })
    .from(clients)
    .where(and(eq(clients.tier, "paid"), inArray(clients.status, ["active", "paused"])))
    .orderBy(asc(clients.accountId));
  if (rows.length === 0) return [];
  const moves = await db
    .selectDistinctOn([proposals.accountId], {
      accountId: proposals.accountId,
      proposalId: proposals.id,
      fromNode: proposals.fromNode,
      toNode: proposals.toNode,
      confirmedPd: executions.confirmedPd,
      stake: proposals.stake,
      rFrom: proposals.rFrom,
      rTo: proposals.rTo,
    })
    .from(executions)
    .innerJoin(proposals, eq(proposals.id, executions.proposalId))
    .where(
      and(
        eq(proposals.state, "executed"),
        eq(executions.result, "SUCCESS"),
        isNotNull(executions.confirmedPd),
        inArray(
          proposals.accountId,
          rows.map((r) => r.accountId),
        ),
      ),
    )
    .orderBy(proposals.accountId, desc(executions.confirmedPd), desc(proposals.pd));
  const byAccount = new Map(moves.map((m) => [m.accountId, m]));
  return rows.map((r) => {
    const m = byAccount.get(r.accountId);
    return {
      ...r,
      status: r.status as "active" | "paused",
      move:
        m && m.confirmedPd !== null
          ? {
              proposalId: m.proposalId,
              fromNode: m.fromNode,
              toNode: m.toNode,
              confirmedPd: m.confirmedPd,
              stake: m.stake,
              rFrom: m.rFrom,
              rTo: m.rTo,
            }
          : null,
    };
  });
}

// ── Assessments ────────────────────────────────────────────────────────────

export type FeeAssessmentRow = typeof feeAssessments.$inferSelect;

/**
 * recorded: written with its message. duplicate: the same assessment is already stored (nothing
 * written). conflict: the id exists with other values. month-assessed: the account already has an
 * assessment under another id for this month. ledger-conflict: the outbox holds another payload under
 * the message id. Nothing is written in the last three cases.
 */
export type RecordAssessmentResult =
  "recorded" | "duplicate" | "conflict" | "month-assessed" | "ledger-conflict";

const sameAssessment = (a: FeeAssessmentRow, b: FeeAssessmentRow) =>
  a.accountId === b.accountId &&
  a.pdFrom === b.pdFrom &&
  a.pdTo === b.pdTo &&
  a.extra === b.extra &&
  a.forfeitNet === b.forfeitNet &&
  a.fee === b.fee &&
  a.basisHashes.length === b.basisHashes.length &&
  a.basisHashes.every((h, i) => h === b.basisHashes[i]);

/**
 * Stores one monthly assessment and queues its `fee_assessed` message, atomically. `month` is the
 * calendar month's first and last period; the assessment must lie inside it.
 */
export async function recordFeeAssessment(
  db: Db,
  row: FeeAssessmentRow,
  ledger: LedgerRow,
  month: { from: number; to: number },
): Promise<RecordAssessmentResult> {
  if (row.pdFrom < month.from || row.pdTo > month.to || row.pdFrom > row.pdTo)
    throw new RangeError(`periods ${row.pdFrom}..${row.pdTo} are not inside ${month.from}..${month.to}`);
  if (row.fee < 0n || row.forfeitNet < 0n) throw new RangeError("fee and forfeit must not be negative");
  if (ledger.msgId !== row.id)
    throw new Error(`message id ${ledger.msgId} is not the assessment id ${row.id}`);
  try {
    return await db.transaction(async (tx) => {
      await lockAccount(tx, row.accountId);
      const [same] = await tx.select().from(feeAssessments).where(eq(feeAssessments.id, row.id));
      if (same) return sameAssessment(same, row) ? "duplicate" : "conflict";
      const [other] = await tx
        .select({ id: feeAssessments.id })
        .from(feeAssessments)
        .where(
          and(
            eq(feeAssessments.accountId, row.accountId),
            ne(feeAssessments.id, row.id),
            lte(feeAssessments.pdFrom, month.to),
            gte(feeAssessments.pdTo, month.from),
          ),
        )
        .limit(1);
      if (other) return "month-assessed";
      await tx.insert(feeAssessments).values(row);
      await enqueueIn(tx, ledger);
      return "recorded";
    });
  } catch (e) {
    if (e instanceof LedgerConflict) return "ledger-conflict";
    throw e;
  }
}

export async function getFeeAssessment(db: Db, id: string): Promise<FeeAssessmentRow | undefined> {
  const [row] = await db.select().from(feeAssessments).where(eq(feeAssessments.id, id));
  return row;
}

/** The account's assessment for a calendar month (any id), if one is stored. */
export async function feeAssessmentForMonth(
  db: Db,
  accountId: string,
  month: { from: number; to: number },
): Promise<FeeAssessmentRow | undefined> {
  const [row] = await db
    .select()
    .from(feeAssessments)
    .where(
      and(
        eq(feeAssessments.accountId, accountId),
        lte(feeAssessments.pdFrom, month.to),
        gte(feeAssessments.pdTo, month.from),
      ),
    )
    .limit(1);
  return row;
}

// ── Collections ────────────────────────────────────────────────────────────

export type FeeCollectionRow = typeof feeCollections.$inferSelect;

export async function getFeeCollection(db: Db, assessmentId: string): Promise<FeeCollectionRow | undefined> {
  const [row] = await db.select().from(feeCollections).where(eq(feeCollections.assessmentId, assessmentId));
  return row;
}

/**
 * Valid-start unix seconds of the account's latest allowance pull, whatever its result (pending,
 * succeeded or failed): every attempt counts against the spend limit.
 */
export async function lastFeePullAt(db: Db, accountId: string): Promise<number | undefined> {
  const [row] = await db
    .select({ at: sql<string | null>`max(${txSecondsSql})` })
    .from(feeCollections)
    .innerJoin(feeAssessments, eq(feeAssessments.id, feeCollections.assessmentId))
    .where(and(eq(feeAssessments.accountId, accountId), eq(feeCollections.method, "allowance")));
  return row?.at == null ? undefined : Number(row.at);
}

export interface FeePullRow {
  assessmentId: string;
  accountId: string;
  txId: string;
  amount: bigint;
}

/**
 * recorded: the pull may be sent. duplicate: this transaction is already recorded for the assessment.
 * already-collected: the assessment has a collection (or a pull in flight). within-window: the account
 * had an allowance pull less than `windowDays` before this one. over-assessed: the amount is not
 * positive or exceeds the assessed fee. no-assessment: unknown assessment or another account's.
 */
export type RecordPullResult =
  "recorded" | "duplicate" | "already-collected" | "within-window" | "over-assessed" | "no-assessment";

/** Records an allowance pull before it is sent, enforcing the spend limit again (see file comment). */
export async function recordFeePull(db: Db, row: FeePullRow, windowDays: number): Promise<RecordPullResult> {
  if (!Number.isSafeInteger(windowDays) || windowDays <= 0) throw new RangeError(`bad window ${windowDays}`);
  const at = feeTxSeconds(row.txId);
  return db.transaction(async (tx) => {
    await lockAccount(tx, row.accountId);
    const [asm] = await tx
      .select({ accountId: feeAssessments.accountId, fee: feeAssessments.fee })
      .from(feeAssessments)
      .where(eq(feeAssessments.id, row.assessmentId));
    if (!asm || asm.accountId !== row.accountId) return "no-assessment";
    const [existing] = await tx
      .select({ txId: feeCollections.txId })
      .from(feeCollections)
      .where(eq(feeCollections.assessmentId, row.assessmentId));
    if (existing) return existing.txId === row.txId ? "duplicate" : "already-collected";
    if (row.amount <= 0n || row.amount > asm.fee) return "over-assessed";
    const [recent] = await tx
      .select({ txId: feeCollections.txId })
      .from(feeCollections)
      .innerJoin(feeAssessments, eq(feeAssessments.id, feeCollections.assessmentId))
      .where(
        and(
          eq(feeAssessments.accountId, row.accountId),
          eq(feeCollections.method, "allowance"),
          sql`${txSecondsSql} > ${at - windowDays * 86_400}`,
        ),
      )
      .limit(1);
    if (recent) return "within-window";
    await tx.insert(feeCollections).values({
      assessmentId: row.assessmentId,
      txId: row.txId,
      amount: row.amount,
      method: "allowance",
      result: FEE_PULL_PENDING,
    });
    return "recorded";
  });
}

export interface PendingFeePull extends FeePullRow {
  optHashInLedger: boolean;
}

/** Allowance pulls recorded but not yet seen on the mirror, oldest first. */
export async function pendingFeePulls(db: Db, limit = 100): Promise<PendingFeePull[]> {
  return db
    .select({
      assessmentId: feeCollections.assessmentId,
      accountId: feeAssessments.accountId,
      txId: feeCollections.txId,
      amount: feeCollections.amount,
      optHashInLedger: clients.optHashInLedger,
    })
    .from(feeCollections)
    .innerJoin(feeAssessments, eq(feeAssessments.id, feeCollections.assessmentId))
    .innerJoin(clients, eq(clients.accountId, feeAssessments.accountId))
    .where(and(eq(feeCollections.method, "allowance"), eq(feeCollections.result, FEE_PULL_PENDING)))
    .orderBy(asc(txSecondsSql), asc(feeCollections.txId))
    .limit(limit);
}

/** The fee the agent was charged for a pull (mirror charged_tx_fee) and its consensus period. */
export interface PullFee {
  amount: bigint;
  pd: number;
}

const feeCost = (txId: string, fee: PullFee) => ({
  id: `hedera_fee:${txId}`,
  kind: "hedera_fee" as const,
  amount: fee.amount,
  currency: "tinybar" as const,
  txId,
  pd: fee.pd,
});

export type MarkPullResult = "marked" | "not-pending" | "ledger-conflict";

/**
 * The mirror shows the pull succeeded: result SUCCESS, the amount that moved, the charged fee as a
 * `hedera_fee` cost and the `fee_collected` message, in one transaction. Only a pending pull moves,
 * and never to more than was recorded.
 */
export async function markFeePullConfirmed(
  db: Db,
  txId: string,
  amount: bigint,
  fee: PullFee,
  ledger: LedgerRow,
): Promise<MarkPullResult> {
  if (amount <= 0n || fee.amount < 0n) throw new RangeError("amount must be positive and fee non-negative");
  try {
    return await db.transaction(async (tx) => {
      const rows = await tx
        .update(feeCollections)
        .set({ result: FEE_PULL_SUCCESS, amount })
        .where(
          and(
            eq(feeCollections.txId, txId),
            eq(feeCollections.result, FEE_PULL_PENDING),
            eq(feeCollections.method, "allowance"),
            gte(feeCollections.amount, amount),
          ),
        )
        .returning({ txId: feeCollections.txId });
      if (rows.length !== 1) return "not-pending";
      await tx.insert(costs).values(feeCost(txId, fee)).onConflictDoNothing({ target: costs.id });
      await enqueueIn(tx, ledger);
      return "marked";
    });
  } catch (e) {
    if (e instanceof LedgerConflict) return "ledger-conflict";
    throw e;
  }
}

/**
 * The pull reached consensus and failed: nothing moved. The row keeps the mirror result with amount 0
 * (so the month is not pulled again without a person), and the charged fee is booked as a cost.
 */
export async function markFeePullFailed(
  db: Db,
  txId: string,
  result: string,
  fee: PullFee,
): Promise<boolean> {
  if (fee.amount < 0n) throw new RangeError("fee must not be negative");
  if (result === FEE_PULL_PENDING || result === FEE_PULL_SUCCESS)
    throw new RangeError(`not a failure: ${result}`);
  return db.transaction(async (tx) => {
    const rows = await tx
      .update(feeCollections)
      .set({ result, amount: 0n })
      .where(and(eq(feeCollections.txId, txId), eq(feeCollections.result, FEE_PULL_PENDING)))
      .returning({ txId: feeCollections.txId });
    if (rows.length !== 1) return false;
    await tx.insert(costs).values(feeCost(txId, fee)).onConflictDoNothing({ target: costs.id });
    return true;
  });
}

/** Removes a pending pull that can no longer reach consensus: nothing moved, nothing was charged. */
export async function dropFeePull(db: Db, txId: string): Promise<boolean> {
  const rows = await db
    .delete(feeCollections)
    .where(and(eq(feeCollections.txId, txId), eq(feeCollections.result, FEE_PULL_PENDING)))
    .returning({ txId: feeCollections.txId });
  return rows.length === 1;
}

// ── Invoices (Ledger holders) ──────────────────────────────────────────────

export interface OpenInvoiceRow {
  assessmentId: string;
  accountId: string;
  optHashInLedger: boolean;
  fee: bigint;
  pdTo: number;
}

/** Assessments of Ledger-wallet clients with a fee and no collection yet, oldest first. */
export async function openFeeInvoices(db: Db, limit = 500): Promise<OpenInvoiceRow[]> {
  return db
    .select({
      assessmentId: feeAssessments.id,
      accountId: feeAssessments.accountId,
      optHashInLedger: clients.optHashInLedger,
      fee: feeAssessments.fee,
      pdTo: feeAssessments.pdTo,
    })
    .from(feeAssessments)
    .innerJoin(clients, eq(clients.accountId, feeAssessments.accountId))
    .leftJoin(feeCollections, eq(feeCollections.assessmentId, feeAssessments.id))
    .where(
      and(
        eq(clients.walletKind, "ledger"),
        sql`${feeAssessments.fee} > 0`,
        isNull(feeCollections.assessmentId),
      ),
    )
    .orderBy(asc(feeAssessments.pdTo), asc(feeAssessments.id))
    .limit(limit);
}

export type RecordInvoiceResult = "recorded" | "already-collected" | "over-assessed" | "ledger-conflict";

/** Records a paid invoice (amount ≤ the assessed fee) with its `fee_collected` message, atomically. */
export async function recordFeeInvoicePayment(
  db: Db,
  payment: { assessmentId: string; txId: string; amount: bigint },
  ledger: LedgerRow,
): Promise<RecordInvoiceResult> {
  try {
    return await db.transaction(async (tx) => {
      const [asm] = await tx
        .select({ fee: feeAssessments.fee, accountId: feeAssessments.accountId })
        .from(feeAssessments)
        .where(eq(feeAssessments.id, payment.assessmentId));
      if (!asm) throw new Error(`no assessment ${payment.assessmentId}`);
      await lockAccount(tx, asm.accountId);
      if (payment.amount <= 0n || payment.amount > asm.fee) return "over-assessed";
      const inserted = await tx
        .insert(feeCollections)
        .values({ ...payment, method: "invoice", result: FEE_PULL_SUCCESS })
        .onConflictDoNothing({ target: feeCollections.assessmentId })
        .returning({ txId: feeCollections.txId });
      if (inserted.length === 0) return "already-collected";
      await enqueueIn(tx, ledger);
      return "recorded";
    });
  } catch (e) {
    if (e instanceof LedgerConflict) return "ledger-conflict";
    throw e;
  }
}
