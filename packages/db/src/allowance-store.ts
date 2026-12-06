import { and, asc, desc, eq, gt, inArray, isNull, lte, ne, or, sql } from "drizzle-orm";
import type { clientStatus, clientTier, walletKind } from "./schema.ts";
import { auditLog, clients, feeAssessments, feeCollections, ledgerOutbox } from "./schema.ts";
import { FEE_PULL_SUCCESS } from "./fee-store.ts";
import type { Db } from "./store.ts";

/**
 * Allowance watcher storage (build plan Section 4.3 `allowance`, Section 4.5 hourly reconcile,
 * Phase 4 C "an allowance revoked or below the next fee").
 *
 * clients.allowance_cap is the watcher's record of the holder's HIP-336 HBAR allowance to the agent:
 * the amount last seen approved on chain and published (tinybar; 0 after a revocation; null when no
 * allowance was ever seen). The watcher alone writes it, so a change is "the mirror's granted amount
 * differs from allowance_cap". A change is one transaction: the new cap, the `allowance` outbox message
 * and an audit_log row, so the cap and its message exist together or not at all.
 *
 * clients.allowance_remaining and allowance_seen_at are the watcher's last reading of what is left of
 * the allowance, written on every observation (recordAllowanceSeen), not only on cap changes.
 */

type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

export interface AllowanceWatchRow {
  accountId: string;
  tier: (typeof clientTier.enumValues)[number];
  walletKind: (typeof walletKind.enumValues)[number];
  status: (typeof clientStatus.enumValues)[number];
  /** Last cap seen on chain and published; null when none was ever seen. */
  allowanceCap: bigint | null;
  optHashInLedger: boolean;
}

/**
 * Clients whose allowance to the agent is watched: paid clients not offboarded and not on Ledger (a
 * Ledger cannot sign CryptoApproveAllowance, Section 3.2), plus anyone with a live recorded cap
 * (cap > 0) whatever their tier, status or wallet, so a revocation after leaving is still seen.
 */
export async function allowanceWatchClients(db: Db): Promise<AllowanceWatchRow[]> {
  return db
    .select({
      accountId: clients.accountId,
      tier: clients.tier,
      walletKind: clients.walletKind,
      status: clients.status,
      allowanceCap: clients.allowanceCap,
      optHashInLedger: clients.optHashInLedger,
    })
    .from(clients)
    .where(
      or(
        and(eq(clients.tier, "paid"), ne(clients.status, "offboarded"), ne(clients.walletKind, "ledger")),
        gt(clients.allowanceCap, 0n),
      ),
    )
    .orderBy(asc(clients.accountId));
}

/** The fee the next allowance pull is for. */
export interface NextFee {
  /** fee_assessments.id (the `fee_assessed` message id). */
  assessmentId: string;
  /** Tinybar, positive. */
  fee: bigint;
  pdTo: number;
}

/**
 * Per account, the latest unpaid assessment: the one with the highest pd_to among those with a
 * positive fee and no successful collection (a pending or failed pull is still unpaid). Accounts
 * without one are absent from the map.
 */
export async function nextFees(db: Db, accountIds: readonly string[]): Promise<Map<string, NextFee>> {
  if (accountIds.length === 0) return new Map();
  const paid = db
    .select({ one: sql`1` })
    .from(feeCollections)
    .where(
      and(eq(feeCollections.assessmentId, feeAssessments.id), eq(feeCollections.result, FEE_PULL_SUCCESS)),
    );
  const rows = await db
    .selectDistinctOn([feeAssessments.accountId], {
      accountId: feeAssessments.accountId,
      assessmentId: feeAssessments.id,
      fee: feeAssessments.fee,
      pdTo: feeAssessments.pdTo,
    })
    .from(feeAssessments)
    .where(
      and(
        inArray(feeAssessments.accountId, [...accountIds]),
        gt(feeAssessments.fee, 0n),
        sql`not exists (${paid})`,
      ),
    )
    .orderBy(feeAssessments.accountId, desc(feeAssessments.pdTo), desc(feeAssessments.id));
  return new Map(rows.map((r) => [r.accountId, { assessmentId: r.assessmentId, fee: r.fee, pdTo: r.pdTo }]));
}

export type AllowanceChangeState = "granted" | "changed" | "revoked";

export interface AllowanceChange {
  accountId: string;
  /** allowance_cap as the watcher read it; the change is refused ("stale") if it moved since. */
  before: bigint | null;
  /** The cap after the change, tinybar: the mirror's amount_granted, 0 when revoked. */
  cap: bigint;
  state: AllowanceChangeState;
  /** The approving transaction (mirror form, 0.0.x-seconds-nanos). Kept in the audit log. */
  tx: string;
  /** Its consensus timestamp, the allowance record's timestamp.from. */
  consensusTimestamp: string;
  /** What the agent may still pull, tinybar, when read. */
  remaining: bigint;
  /** The `allowance` message as encoded for the outbox. */
  ledger: { msgId: string; payload: string };
  /** audit_log.actor. */
  actor: string;
}

/**
 * recorded: cap, message and audit row written. duplicate: this message is already queued with the
 * same payload (the change was recorded before); nothing written. stale: allowance_cap is no longer
 * `before`. not-found: no such client. ledger-conflict: the outbox holds another payload under the id.
 * Anything but "recorded" writes nothing.
 */
export type RecordAllowanceResult = "recorded" | "duplicate" | "stale" | "not-found" | "ledger-conflict";

class Abort extends Error {
  readonly result: RecordAllowanceResult;
  constructor(result: RecordAllowanceResult) {
    super(result);
    this.result = result;
  }
}

async function queueIn(tx: Tx, ledger: AllowanceChange["ledger"]): Promise<void> {
  const inserted = await tx
    .insert(ledgerOutbox)
    .values(ledger)
    .onConflictDoNothing({ target: ledgerOutbox.msgId })
    .returning({ msgId: ledgerOutbox.msgId });
  if (inserted.length === 0) throw new Abort("ledger-conflict");
}

/** One read of a holder's allowance by the watcher. */
export interface AllowanceSeen {
  accountId: string;
  /** What the agent may still pull, tinybar: the mirror's `amount`, 0 when it lists no allowance. */
  remaining: bigint;
  /** When it was read (the watcher's run time). */
  seenAt: Date;
}

/** recorded: written. older: a later read is already stored; nothing written. not-found: no such client. */
export type RecordAllowanceSeenResult = "recorded" | "older" | "not-found";

/**
 * Stores the remaining allowance and its read time (clients.allowance_remaining, allowance_seen_at) on
 * every observation, changed or not. Not audited and not published: it is a reading, not a change of
 * the cap. A read older than the stored one never overwrites it.
 */
export async function recordAllowanceSeen(db: Db, s: AllowanceSeen): Promise<RecordAllowanceSeenResult> {
  if (s.remaining < 0n) throw new RangeError(`remaining allowance must not be negative: ${s.remaining}`);
  const updated = await db
    .update(clients)
    .set({ allowanceRemaining: s.remaining, allowanceSeenAt: s.seenAt })
    .where(
      and(
        eq(clients.accountId, s.accountId),
        or(isNull(clients.allowanceSeenAt), lte(clients.allowanceSeenAt, s.seenAt)),
      ),
    )
    .returning({ accountId: clients.accountId });
  if (updated.length > 0) return "recorded";
  const [exists] = await db
    .select({ accountId: clients.accountId })
    .from(clients)
    .where(eq(clients.accountId, s.accountId));
  return exists ? "older" : "not-found";
}

/** Records an observed allowance change (see the file comment). Idempotent on the message id. */
export async function recordAllowanceChange(db: Db, c: AllowanceChange): Promise<RecordAllowanceResult> {
  if (c.cap < 0n) throw new RangeError(`allowance cap must not be negative: ${c.cap}`);
  if (c.state === "revoked" && c.cap !== 0n)
    throw new RangeError(`a revoked allowance has cap 0, not ${c.cap}`);
  try {
    return await db.transaction(async (tx) => {
      const [client] = await tx
        .select({ allowanceCap: clients.allowanceCap })
        .from(clients)
        .where(eq(clients.accountId, c.accountId))
        .for("update");
      if (!client) return "not-found";
      const [queued] = await tx
        .select({ payload: ledgerOutbox.payload })
        .from(ledgerOutbox)
        .where(eq(ledgerOutbox.msgId, c.ledger.msgId));
      if (queued) return queued.payload === c.ledger.payload ? "duplicate" : "ledger-conflict";
      if (client.allowanceCap !== c.before) return "stale";
      await tx.update(clients).set({ allowanceCap: c.cap }).where(eq(clients.accountId, c.accountId));
      await queueIn(tx, c.ledger);
      await tx.insert(auditLog).values({
        actor: c.actor,
        entity: "client",
        entityId: c.accountId,
        action: `allowance:${c.state}`,
        before: { allowanceCap: c.before?.toString() ?? null },
        after: {
          allowanceCap: c.cap.toString(),
          state: c.state,
          tx: c.tx,
          consensusTimestamp: c.consensusTimestamp,
          remaining: c.remaining.toString(),
          ledgerMsgId: c.ledger.msgId,
        },
      });
      return "recorded";
    });
  } catch (e) {
    if (e instanceof Abort) return e.result;
    throw e;
  }
}
