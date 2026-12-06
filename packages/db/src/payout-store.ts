import { and, asc, eq, inArray, isNull, sql } from "drizzle-orm";
import type { payoutReason } from "./schema.ts";
import { clients, costs, ledgerOutbox, payoutTriggers } from "./schema.ts";
import type { Db } from "./store.ts";

/**
 * Payout triggers (build plan Phase 2 task E). The keeper records a trigger under its transaction ID
 * before it sends the bytes (as the outbox does), so a crash after sending never causes a second
 * trigger that day. One trigger per account per day: the day is the staking period of the transaction
 * ID's valid start (payout_triggers has no period column; see the trigger's `0.0.x-seconds-nanos` ID).
 * Once the mirror shows the record, `reward_paid` is set, the charged fee is recorded as a `hedera_fee`
 * cost and the `payout_trigger` ledger message is queued, in the same database transaction. A trigger that never reached consensus is
 * dropped; one that reached consensus and failed keeps no trigger row but still records its fee.
 */
export type PayoutReason = (typeof payoutReason.enumValues)[number];

export interface PayoutTriggerRow {
  accountId: string;
  txId: string;
  reason: PayoutReason;
}

export type RecordTriggerResult = "recorded" | "duplicate" | "already-triggered";

const TX_ID = /^\d+\.\d+\.\d+-(\d+)-\d{9}$/;

/** Staking period of a mirror-form transaction ID's valid start. */
export function payoutTriggerPeriod(txId: string): number {
  const m = TX_ID.exec(txId);
  if (!m?.[1]) throw new Error(`not a mirror transaction ID: ${txId}`);
  return Math.floor(Number(m[1]) / 86_400);
}

const triggerPeriodSql = sql<number>`(split_part(${payoutTriggers.txId}, '-', 2)::bigint / 86400)`;

/**
 * Records a trigger before it is sent. Idempotent: the same transaction ID again is "duplicate"; another
 * trigger for the account in the same period is "already-triggered" and nothing is written.
 */
export async function recordPayoutTrigger(db: Db, row: PayoutTriggerRow): Promise<RecordTriggerResult> {
  const pd = payoutTriggerPeriod(row.txId);
  return db.transaction(async (tx) => {
    // Serialises concurrent keepers on the same account for the check-then-insert below.
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`payout-trigger:${row.accountId}`}))`);
    const [same] = await tx
      .select({ accountId: payoutTriggers.accountId })
      .from(payoutTriggers)
      .where(eq(payoutTriggers.txId, row.txId));
    if (same) return same.accountId === row.accountId ? "duplicate" : "already-triggered";
    const [other] = await tx
      .select({ txId: payoutTriggers.txId })
      .from(payoutTriggers)
      .where(and(eq(payoutTriggers.accountId, row.accountId), sql`${triggerPeriodSql} = ${pd}`))
      .limit(1);
    if (other) return "already-triggered";
    await tx.insert(payoutTriggers).values(row);
    return "recorded";
  });
}

/** Accounts with a trigger recorded (sent, confirmed or still in flight) in period `pd`. */
export async function payoutTriggeredAccounts(db: Db, pd: number): Promise<Set<string>> {
  const rows = await db
    .selectDistinct({ accountId: payoutTriggers.accountId })
    .from(payoutTriggers)
    .where(sql`${triggerPeriodSql} = ${pd}`);
  return new Set(rows.map((r) => r.accountId));
}

export interface UnconfirmedTriggerRow extends PayoutTriggerRow {
  /**
   * clients.opt_hash_in_ledger, for the `payout_trigger` message queued on confirmation. True (the
   * column default, and the private choice) when the account has no client row.
   */
  optHashInLedger: boolean;
}

/** Triggers whose record the mirror has not yet confirmed (reward_paid not set). */
export async function unconfirmedPayoutTriggers(db: Db, limit = 100): Promise<UnconfirmedTriggerRow[]> {
  const rows = await db
    .select({
      accountId: payoutTriggers.accountId,
      txId: payoutTriggers.txId,
      reason: payoutTriggers.reason,
      optHashInLedger: clients.optHashInLedger,
    })
    .from(payoutTriggers)
    .leftJoin(clients, eq(clients.accountId, payoutTriggers.accountId))
    .where(isNull(payoutTriggers.rewardPaid))
    .orderBy(asc(payoutTriggers.id))
    .limit(limit);
  return rows.map((r) => ({ ...r, optHashInLedger: r.optHashInLedger ?? true }));
}

/** The fee a trigger was charged (mirror charged_tx_fee) and the period of its consensus timestamp. */
export interface TriggerFee {
  amount: bigint;
  pd: number;
}

const feeCost = (txId: string, fee: TriggerFee) => ({
  id: `hedera_fee:${txId}`,
  kind: "hedera_fee" as const,
  amount: fee.amount,
  currency: "tinybar" as const,
  txId,
  pd: fee.pd,
});

/** The `payout_trigger` ledger message (id `payout_trigger:<tx>`), as encoded for the outbox. */
export interface TriggerLedgerMessage {
  msgId: string;
  payload: string;
}

/**
 * confirmed: this call set reward_paid, booked the fee and queued the message. unchanged: the row was
 * not an unconfirmed trigger (a re-confirm); nothing was written. ledger-conflict: the outbox holds a
 * different payload under the message id; everything was rolled back.
 */
export type ConfirmTriggerResult = "confirmed" | "unchanged" | "ledger-conflict";

class LedgerConflict extends Error {}

/**
 * Sets reward_paid from the mirror record, records the charged fee as a `hedera_fee` cost and queues
 * the `payout_trigger` ledger message, in one transaction (as closeProposal does for move_executed).
 * Only an unconfirmed row moves. The outbox is idempotent on the message id: the same payload already
 * queued is accepted, a different one rolls the whole confirmation back.
 */
export async function markPayoutTriggerConfirmed(
  db: Db,
  txId: string,
  rewardPaid: bigint,
  fee: TriggerFee,
  ledger: TriggerLedgerMessage,
): Promise<ConfirmTriggerResult> {
  if (rewardPaid < 0n || fee.amount < 0n) throw new RangeError("reward and fee must not be negative");
  if (ledger.msgId !== `payout_trigger:${txId}`)
    throw new RangeError(`ledger message ${ledger.msgId} is not the payout_trigger of ${txId}`);
  try {
    return await db.transaction(async (tx) => {
      const rows = await tx
        .update(payoutTriggers)
        .set({ rewardPaid })
        .where(and(eq(payoutTriggers.txId, txId), isNull(payoutTriggers.rewardPaid)))
        .returning({ txId: payoutTriggers.txId });
      if (rows.length !== 1) return "unchanged";
      const queued = await tx
        .insert(ledgerOutbox)
        .values({ msgId: ledger.msgId, payload: ledger.payload })
        .onConflictDoNothing({ target: ledgerOutbox.msgId })
        .returning({ msgId: ledgerOutbox.msgId });
      if (queued.length === 0) {
        const [existing] = await tx
          .select({ payload: ledgerOutbox.payload })
          .from(ledgerOutbox)
          .where(eq(ledgerOutbox.msgId, ledger.msgId));
        if (existing?.payload !== ledger.payload) throw new LedgerConflict();
      }
      await tx.insert(costs).values(feeCost(txId, fee)).onConflictDoNothing({ target: costs.id });
      return "confirmed";
    });
  } catch (e) {
    if (e instanceof LedgerConflict) return "ledger-conflict";
    throw e;
  }
}

/**
 * A trigger that reached consensus but failed: it paid nothing, so its row is removed (the account can
 * be triggered again), and the fee it was still charged is recorded as a cost. Returns false if the row
 * was not an unconfirmed trigger.
 */
export async function markPayoutTriggerFailed(db: Db, txId: string, fee: TriggerFee): Promise<boolean> {
  if (fee.amount < 0n) throw new RangeError("fee must not be negative");
  return db.transaction(async (tx) => {
    const rows = await tx
      .delete(payoutTriggers)
      .where(and(eq(payoutTriggers.txId, txId), isNull(payoutTriggers.rewardPaid)))
      .returning({ txId: payoutTriggers.txId });
    if (rows.length !== 1) return false;
    await tx.insert(costs).values(feeCost(txId, fee)).onConflictDoNothing({ target: costs.id });
    return true;
  });
}

/** Removes an unconfirmed trigger that can no longer reach consensus (its valid window has passed). */
export async function dropPayoutTrigger(db: Db, txId: string): Promise<boolean> {
  const rows = await db
    .delete(payoutTriggers)
    .where(and(eq(payoutTriggers.txId, txId), isNull(payoutTriggers.rewardPaid)))
    .returning({ txId: payoutTriggers.txId });
  return rows.length === 1;
}

export interface KeeperClientRow {
  accountId: string;
  tier: "free" | "paid";
}

/**
 * Clients the payout keeper protects: active and paused (a paused client still has rewards pending).
 * Onboarding and offboarded clients are left alone.
 */
export async function payoutKeeperClients(db: Db): Promise<KeeperClientRow[]> {
  return db
    .select({ accountId: clients.accountId, tier: clients.tier })
    .from(clients)
    .where(inArray(clients.status, ["active", "paused"]))
    .orderBy(asc(clients.accountId));
}
