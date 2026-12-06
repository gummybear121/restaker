import { parseMirrorJson } from "@restaker/core";
import { z } from "zod";
import { MirrorHttpError } from "./mirror/client.ts";
import { AllSourcesFailedError, type Mirror } from "./mirror/failover.ts";

/**
 * Confirms a submitted ledger message on the mirror (task F2): the submit transaction reached
 * consensus with SUCCESS on our topic, and the message stored there is byte-for-byte our payload.
 * Returns the topic sequence number and running hash recorded in the outbox.
 */
export type LedgerConfirmation =
  | { state: "not-found" }
  | { state: "failed"; result: string }
  | { state: "mismatch"; reason: string }
  | {
      state: "confirmed";
      topicSeq: bigint;
      /** Running hash, hex. */
      runningHash: string;
      consensusTimestamp: string;
      /** Fee actually charged, tinybar (feeds the daily `cost:hcs` message). */
      chargedFee: bigint;
    };

const TxSchema = z.object({
  transactions: z.array(
    z.object({
      consensus_timestamp: z.string(),
      entity_id: z.string().nullable(),
      name: z.string(),
      result: z.string(),
      charged_tx_fee: z.bigint(),
      transaction_id: z.string(),
    }),
  ),
});

const MessageSchema = z.object({
  consensus_timestamp: z.string(),
  topic_id: z.string(),
  message: z.string(),
  running_hash: z.string(),
  sequence_number: z.bigint(),
  // The SDK sends chunk info even for a one-chunk message, so the mirror reports {number: 1, total: 1}.
  chunk_info: z.object({ number: z.bigint(), total: z.bigint() }).nullable().optional(),
});

export const transactionPath = (txId: string) => `/api/v1/transactions/${txId}`;
export const topicMessagePath = (ts: string) => `/api/v1/topics/messages/${ts}`;

/** True when every mirror source answered 404: the entity is not (yet) known. */
export function isNotFound(err: unknown): boolean {
  return (
    err instanceof AllSourcesFailedError &&
    err.errors.every((e) => e.error instanceof MirrorHttpError && e.error.status === 404)
  );
}

export async function confirmLedgerMessage(
  mirror: Mirror,
  txId: string,
  topicId: string,
  payload: string,
): Promise<LedgerConfirmation> {
  let txText: string;
  try {
    txText = (await mirror.get(transactionPath(txId))).text;
  } catch (err) {
    if (isNotFound(err)) return { state: "not-found" };
    throw err;
  }
  // A duplicate submission can appear as a second record; the first SUCCESS is the one that counts.
  const records = TxSchema.parse(parseMirrorJson(txText)).transactions.filter(
    (t) => t.transaction_id === txId,
  );
  if (records.length === 0) return { state: "not-found" };
  const tx = records.find((t) => t.result === "SUCCESS");
  if (!tx) return { state: "failed", result: records.map((t) => t.result).join(",") };
  if (tx.name !== "CONSENSUSSUBMITMESSAGE") return { state: "mismatch", reason: `transaction is ${tx.name}` };
  if (tx.entity_id !== topicId)
    return { state: "mismatch", reason: `topic ${tx.entity_id}, expected ${topicId}` };

  const msg = MessageSchema.parse(
    parseMirrorJson((await mirror.get(topicMessagePath(tx.consensus_timestamp))).text),
  );
  if (msg.topic_id !== topicId) return { state: "mismatch", reason: `message on topic ${msg.topic_id}` };
  const chunk = msg.chunk_info;
  if (chunk && (chunk.total !== 1n || chunk.number !== 1n))
    return { state: "mismatch", reason: `message was chunked (${chunk.number} of ${chunk.total})` };
  const stored = Buffer.from(msg.message, "base64").toString("utf8");
  if (stored !== payload) return { state: "mismatch", reason: "stored message differs from the payload" };
  return {
    state: "confirmed",
    topicSeq: msg.sequence_number,
    runningHash: Buffer.from(msg.running_hash, "base64").toString("hex"),
    consensusTimestamp: tx.consensus_timestamp,
    chargedFee: tx.charged_tx_fee,
  };
}
