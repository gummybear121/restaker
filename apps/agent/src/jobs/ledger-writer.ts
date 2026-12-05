import { mirrorTimestampSeconds, periodOf } from "@restaker/core";
import type { Db, HcsFee, OutboxRow, SubmittedRow } from "@restaker/db";
import {
  markLedgerConfirmed,
  markLedgerSubmitted,
  pendingLedgerMessages,
  requeueLedgerMessage,
  submittedLedgerMessages,
} from "@restaker/db";
import type { LedgerConfirmation, LedgerSigner } from "@restaker/hedera";
import { buildSignedLedgerMessage } from "@restaker/hedera";

/**
 * HCS ledger outbox writer (build plan task F2). Exactly-once without a coordinator:
 *  1. The transaction ID is recorded (pending → submitted) before the bytes are sent, so a crash
 *     after sending can never cause a second, different submission.
 *  2. A submission the mirror still does not know after its valid window (+ grace) can never reach
 *     consensus, so it is safe to put back to pending and sign again under a new ID.
 *  3. A failed or mismatched submission is reported, not retried: a person looks at it.
 */
export interface OutboxStore {
  pending(limit: number): Promise<OutboxRow[]>;
  submitted(limit: number): Promise<SubmittedRow[]>;
  markSubmitted(msgId: string, tx: string): Promise<boolean>;
  /** Also records the message's charged fee as an `hcs` cost, atomically. */
  markConfirmed(msgId: string, topicSeq: bigint, runningHash: string, fee: HcsFee): Promise<boolean>;
  requeue(msgId: string, tx: string): Promise<boolean>;
}

export function dbOutbox(db: Db): OutboxStore {
  return {
    pending: (limit) => pendingLedgerMessages(db, limit),
    submitted: (limit) => submittedLedgerMessages(db, limit),
    markSubmitted: (id, tx) => markLedgerSubmitted(db, id, tx),
    markConfirmed: (id, seq, hash, fee) => markLedgerConfirmed(db, id, seq, hash, fee),
    requeue: (id, tx) => requeueLedgerMessage(db, id, tx),
  };
}

export interface LedgerWriterDeps {
  outbox: OutboxStore;
  topicId: string;
  payer: string;
  submitNodeAccountId: string;
  signer: LedgerSigner;
  /** Sends signed bytes to the network. A throw leaves the row submitted; rule 2 recovers it. */
  send: (bytes: Uint8Array) => Promise<void>;
  /** Mirror confirmation, normally confirmLedgerMessage bound to the mirror and topic. */
  confirm: (txId: string, payload: string) => Promise<LedgerConfirmation>;
  now?: () => Date;
}

export interface LedgerWriterReport {
  confirmed: { msgId: string; topicSeq: bigint; chargedFee: bigint }[];
  waiting: string[];
  requeued: string[];
  submitted: { msgId: string; tx: string }[];
  /** Needs a person: failed at consensus, stored bytes differ, or the send threw. */
  problems: { msgId: string; detail: string }[];
}

export const VALID_DURATION_S = 120;
/** Mirror ingest lag allowance before an unseen submission is declared dead. */
export const EXPIRY_GRACE_S = 300;
/** Valid start this far in the past, so node clock skew never rejects it as in the future. */
const START_SKEW_MS = 5_000;

const validStartSeconds = (tx: string): number => Number(tx.split("-")[1]);

export async function runLedgerWriter(deps: LedgerWriterDeps, limit = 20): Promise<LedgerWriterReport> {
  const now = deps.now ?? (() => new Date());
  const report: LedgerWriterReport = {
    confirmed: [],
    waiting: [],
    requeued: [],
    submitted: [],
    problems: [],
  };

  for (const row of await deps.outbox.submitted(limit)) {
    const c = await deps.confirm(row.submittedTx, row.payload);
    if (c.state === "confirmed") {
      await deps.outbox.markConfirmed(row.msgId, c.topicSeq, c.runningHash, {
        txId: row.submittedTx,
        amount: c.chargedFee,
        pd: periodOf(mirrorTimestampSeconds(c.consensusTimestamp)),
      });
      report.confirmed.push({ msgId: row.msgId, topicSeq: c.topicSeq, chargedFee: c.chargedFee });
    } else if (c.state === "not-found") {
      const dead =
        now().getTime() / 1000 > validStartSeconds(row.submittedTx) + VALID_DURATION_S + EXPIRY_GRACE_S;
      if (dead && (await deps.outbox.requeue(row.msgId, row.submittedTx))) report.requeued.push(row.msgId);
      else report.waiting.push(row.msgId);
    } else {
      const detail = c.state === "failed" ? `failed at consensus: ${c.result}` : `mismatch: ${c.reason}`;
      report.problems.push({ msgId: row.msgId, detail: `${row.submittedTx} ${detail}` });
    }
  }

  const pending = await deps.outbox.pending(limit);
  for (const [i, row] of pending.entries()) {
    // Distinct valid starts give each message its own transaction ID within one run.
    const validStart = new Date(now().getTime() - START_SKEW_MS + i);
    const signed = await buildSignedLedgerMessage(
      {
        topicId: deps.topicId,
        payer: deps.payer,
        submitNodeAccountId: deps.submitNodeAccountId,
        validStart,
        validDurationSeconds: VALID_DURATION_S,
        message: row.payload,
      },
      deps.signer,
    );
    if (!(await deps.outbox.markSubmitted(row.msgId, signed.transactionId))) continue; // another writer has it
    report.submitted.push({ msgId: row.msgId, tx: signed.transactionId });
    try {
      await deps.send(signed.bytes);
    } catch (err) {
      report.problems.push({
        msgId: row.msgId,
        detail: `send failed (requeued after expiry): ${String(err)}`,
      });
    }
  }
  return report;
}
