import { and, asc, eq, inArray, lte } from "drizzle-orm";
import { auditLog, clients, executions, ledgerOutbox, proposals } from "./schema.ts";
import type { Db } from "./store.ts";

/**
 * Reconciler storage (build plan Phase 2 task D). The job reads the open proposals, decides each one
 * against the mirror (packages/core reconcile.ts) and closes it here. A close is one transaction:
 * the proposal's state, its execution row, its `move_executed` outbox message and an audit entry.
 * Only an open or signed proposal moves, so a re-run of the same hour writes nothing twice.
 */

/** The proposals.state values the reconciler reads. */
export type OpenProposalState = "open" | "signed";
/** The states the reconciler closes a proposal into. */
export type ClosedProposalState = "executed" | "expired" | "rejected" | "failed";

export interface OpenProposalRow {
  id: string;
  pd: number;
  accountId: string;
  fromNode: number | null;
  toNode: number;
  state: OpenProposalState;
  expiresAt: Date;
  /** clients.opt_hash_in_ledger: publish a salted hash instead of the account ID. */
  optHashInLedger: boolean;
}

const OPEN_STATES: OpenProposalState[] = ["open", "signed"];

/**
 * Open and signed proposals, oldest period first. With `expiringBefore`, only those whose
 * expires_at is at or before it (the ones the hourly run must expire).
 */
export async function listOpenProposals(
  db: Db,
  opts: { expiringBefore?: Date; limit?: number } = {},
): Promise<OpenProposalRow[]> {
  const rows = await db
    .select({
      id: proposals.id,
      pd: proposals.pd,
      accountId: proposals.accountId,
      fromNode: proposals.fromNode,
      toNode: proposals.toNode,
      state: proposals.state,
      expiresAt: proposals.expiresAt,
      optHashInLedger: clients.optHashInLedger,
    })
    .from(proposals)
    .innerJoin(clients, eq(clients.accountId, proposals.accountId))
    .where(
      and(
        inArray(proposals.state, OPEN_STATES),
        opts.expiringBefore ? lte(proposals.expiresAt, opts.expiringBefore) : undefined,
      ),
    )
    .orderBy(asc(proposals.pd), asc(proposals.id))
    .limit(opts.limit ?? 10_000);
  return rows.map((r) => ({ ...r, state: r.state as OpenProposalState }));
}

/** An executions row. confirmedPd is null for a failed attempt. */
export interface ExecutionRecord {
  txId: string;
  /** Mirror result code, e.g. SUCCESS or INSUFFICIENT_PAYER_BALANCE. */
  result: string;
  confirmedPd: number | null;
  /** direct and schedule are Restaker-built moves; manual is a change made outside Restaker. */
  path: "direct" | "schedule" | "manual";
}

export interface ProposalClose {
  proposalId: string;
  state: ClosedProposalState;
  execution?: ExecutionRecord;
  /** The ledger message to queue with the close (move_executed), as encoded for the outbox. */
  ledger?: { msgId: string; payload: string };
  /** Who closed it (audit_log.actor) and what was seen (merged into audit_log.after). JSON only. */
  audit: { actor: string; detail?: Record<string, unknown> };
}

/**
 * closed: this call moved the proposal. already-closed: it was not open or signed (a re-run).
 * not-found: no such proposal. ledger-conflict: the outbox holds a different payload under the same
 * message id; nothing was written.
 */
export type CloseResult = "closed" | "already-closed" | "not-found" | "ledger-conflict";

class LedgerConflict extends Error {}

/** Closes one open or signed proposal atomically (see the file comment). Idempotent. */
export async function closeProposal(db: Db, c: ProposalClose): Promise<CloseResult> {
  try {
    return await db.transaction(async (tx) => {
      const [current] = await tx
        .select({ state: proposals.state })
        .from(proposals)
        .where(eq(proposals.id, c.proposalId))
        .for("update");
      if (!current) return "not-found";
      if (current.state !== "open" && current.state !== "signed") return "already-closed";

      if (c.execution) {
        await tx
          .insert(executions)
          .values({ proposalId: c.proposalId, ...c.execution })
          .onConflictDoNothing({ target: executions.proposalId });
      }
      if (c.ledger) {
        const inserted = await tx
          .insert(ledgerOutbox)
          .values({ msgId: c.ledger.msgId, payload: c.ledger.payload })
          .onConflictDoNothing({ target: ledgerOutbox.msgId })
          .returning({ msgId: ledgerOutbox.msgId });
        if (inserted.length === 0) {
          const [existing] = await tx
            .select({ payload: ledgerOutbox.payload })
            .from(ledgerOutbox)
            .where(eq(ledgerOutbox.msgId, c.ledger.msgId));
          if (existing?.payload !== c.ledger.payload) throw new LedgerConflict();
        }
      }
      await tx
        .update(proposals)
        .set({ state: c.state })
        .where(and(eq(proposals.id, c.proposalId), inArray(proposals.state, OPEN_STATES)));
      await tx.insert(auditLog).values({
        actor: c.audit.actor,
        entity: "proposal",
        entityId: c.proposalId,
        action: `reconcile:${c.state}`,
        before: { state: current.state },
        after: {
          ...c.audit.detail,
          state: c.state,
          ...(c.execution ? { execution: c.execution } : {}),
          ...(c.ledger ? { ledgerMsgId: c.ledger.msgId } : {}),
        },
      });
      return "closed";
    });
  } catch (e) {
    if (e instanceof LedgerConflict) return "ledger-conflict";
    throw e;
  }
}

/** The execution recorded for a proposal, if any. */
export async function getExecution(db: Db, proposalId: string): Promise<ExecutionRecord | undefined> {
  const [row] = await db
    .select({
      txId: executions.txId,
      result: executions.result,
      confirmedPd: executions.confirmedPd,
      path: executions.path,
    })
    .from(executions)
    .where(eq(executions.proposalId, proposalId));
  return row;
}
