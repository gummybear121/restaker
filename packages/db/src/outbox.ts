import { and, asc, count, eq, sum } from "drizzle-orm";
import { costs, ledgerOutbox } from "./schema.ts";
import type { Db } from "./store.ts";

/**
 * HCS ledger outbox (build plan Phase 1 task F2): every ledger message is first written here, keyed by
 * its `id`, then a writer submits pending rows to the topic. Enqueueing is idempotent: the same id with
 * the same payload is a no-op; the same id with a different payload is a conflict and is never sent.
 */
export type EnqueueResult = "queued" | "duplicate" | "conflict";

export async function enqueueLedgerMessage(db: Db, msgId: string, payload: string): Promise<EnqueueResult> {
  const inserted = await db
    .insert(ledgerOutbox)
    .values({ msgId, payload })
    .onConflictDoNothing({ target: ledgerOutbox.msgId })
    .returning({ msgId: ledgerOutbox.msgId });
  if (inserted.length > 0) return "queued";
  const [existing] = await db
    .select({ payload: ledgerOutbox.payload })
    .from(ledgerOutbox)
    .where(eq(ledgerOutbox.msgId, msgId));
  return existing?.payload === payload ? "duplicate" : "conflict";
}

export interface OutboxRow {
  msgId: string;
  payload: string;
}

/** Pending messages in insertion-key order (ids sort by type and period). */
export async function pendingLedgerMessages(db: Db, limit = 50): Promise<OutboxRow[]> {
  return db
    .select({ msgId: ledgerOutbox.msgId, payload: ledgerOutbox.payload })
    .from(ledgerOutbox)
    .where(eq(ledgerOutbox.state, "pending"))
    .orderBy(asc(ledgerOutbox.msgId))
    .limit(limit);
}

/** Records the submit transaction. Only a pending row moves; returns false if it was not pending. */
export async function markLedgerSubmitted(db: Db, msgId: string, submittedTx: string): Promise<boolean> {
  const rows = await db
    .update(ledgerOutbox)
    .set({ state: "submitted", submittedTx })
    .where(and(eq(ledgerOutbox.msgId, msgId), eq(ledgerOutbox.state, "pending")))
    .returning({ msgId: ledgerOutbox.msgId });
  return rows.length === 1;
}

/** Records the topic sequence number and running hash once the mirror shows the message. */
/** The fee a confirmed ledger message actually cost, from the mirror's charged_tx_fee. */
export interface HcsFee {
  txId: string;
  amount: bigint;
  /** Staking period of the consensus timestamp. */
  pd: number;
}

/**
 * Records the topic sequence number and running hash once the mirror shows the message, and (when
 * given) its charged fee as an `hcs` cost, in one transaction. Only a submitted row moves.
 */
export async function markLedgerConfirmed(
  db: Db,
  msgId: string,
  topicSeq: bigint,
  runningHash: string,
  fee?: HcsFee,
): Promise<boolean> {
  return db.transaction(async (tx) => {
    const rows = await tx
      .update(ledgerOutbox)
      .set({ state: "confirmed", topicSeq, runningHash })
      .where(and(eq(ledgerOutbox.msgId, msgId), eq(ledgerOutbox.state, "submitted")))
      .returning({ msgId: ledgerOutbox.msgId });
    if (rows.length !== 1) return false;
    if (fee) {
      await tx
        .insert(costs)
        .values({
          id: `hcs:${fee.txId}`,
          kind: "hcs",
          amount: fee.amount,
          currency: "tinybar",
          txId: fee.txId,
          pd: fee.pd,
        })
        .onConflictDoNothing({ target: costs.id });
    }
    return true;
  });
}

/** Σ HCS fees recorded for one period, tinybar, and how many messages they cover. */
export async function hcsCostForPeriod(db: Db, pd: number): Promise<{ amount: bigint; messages: number }> {
  const [row] = await db
    .select({ amount: sum(costs.amount), messages: count() })
    .from(costs)
    .where(and(eq(costs.kind, "hcs"), eq(costs.pd, pd)));
  return { amount: BigInt(row?.amount ?? "0"), messages: row?.messages ?? 0 };
}

export interface SubmittedRow extends OutboxRow {
  submittedTx: string;
}

/** Submitted messages awaiting mirror confirmation. */
export async function submittedLedgerMessages(db: Db, limit = 50): Promise<SubmittedRow[]> {
  const rows = await db
    .select({
      msgId: ledgerOutbox.msgId,
      payload: ledgerOutbox.payload,
      submittedTx: ledgerOutbox.submittedTx,
    })
    .from(ledgerOutbox)
    .where(eq(ledgerOutbox.state, "submitted"))
    .orderBy(asc(ledgerOutbox.msgId))
    .limit(limit);
  return rows.map((r) => ({ ...r, submittedTx: r.submittedTx ?? "" }));
}

/**
 * Puts a submission whose transaction can no longer reach consensus back to pending. Only moves the
 * row if it is still submitted under that exact transaction ID; returns false otherwise.
 */
export async function requeueLedgerMessage(db: Db, msgId: string, submittedTx: string): Promise<boolean> {
  const rows = await db
    .update(ledgerOutbox)
    .set({ state: "pending", submittedTx: null })
    .where(
      and(
        eq(ledgerOutbox.msgId, msgId),
        eq(ledgerOutbox.state, "submitted"),
        eq(ledgerOutbox.submittedTx, submittedTx),
      ),
    )
    .returning({ msgId: ledgerOutbox.msgId });
  return rows.length === 1;
}

/** Number of messages not yet submitted (the health check alerts on a backlog). */
export async function countPendingLedgerMessages(db: Db): Promise<number> {
  const [row] = await db.select({ n: count() }).from(ledgerOutbox).where(eq(ledgerOutbox.state, "pending"));
  return row?.n ?? 0;
}
