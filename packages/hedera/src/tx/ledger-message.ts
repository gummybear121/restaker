import {
  AccountId,
  Hbar,
  PublicKey,
  Timestamp,
  TopicId,
  TopicMessageSubmitTransaction,
  Transaction,
  TransactionId,
} from "@hiero-ledger/sdk";

/**
 * One HCS ledger message (build plan Section 4.3, task F2) as a signed TopicMessageSubmitTransaction.
 * The private key never reaches this code: signing goes through `LedgerSigner.sign`, which takes the
 * transaction body bytes and returns the raw signature. AWS KMS implements it after V11; tests use an
 * in-memory key. The message must fit one chunk, so nothing is ever split across transactions.
 */
export interface LedgerSigner {
  /** The submit key's public key (DER or raw hex), as set on the topic. */
  publicKey: string;
  /**
   * Signs body bytes. Ed25519: the signature over the bytes. ECDSA secp256k1: over keccak256(bytes),
   * as 64-byte r||s (Section 3.6 recipe).
   */
  sign: (bodyBytes: Uint8Array) => Promise<Uint8Array>;
}

export interface LedgerSubmitSpec {
  topicId: string;
  /** The agent account: pays the fee (about $0.0008) and, with the KMS key, signs. */
  payer: string;
  submitNodeAccountId: string;
  validStart: Date;
  /** One JSON line from encodeLedgerMessage, under 1,024 bytes. */
  message: string;
  validDurationSeconds?: number;
  maxFeeTinybar?: bigint;
}

export interface SignedLedgerMessage {
  bytes: Uint8Array;
  /** Mirror-node form, 0.0.x-seconds-nanos. */
  transactionId: string;
}

export const LEDGER_MAX_FEE_TINYBAR = 2_000_000n; // 0.02 HBAR, about 25x the expected fee
const MAX_MESSAGE_BYTES = 1024;
const ENTITY = /^0\.0\.\d+$/;

function entity(id: string, what: string): string {
  if (!ENTITY.test(id)) throw new Error(`${what} must be a 0.0.x ID: ${id}`);
  return id;
}

/** "0.0.5@1796428799.010295687" → "0.0.5-1796428799-010295687" */
export function mirrorTransactionId(id: TransactionId): string {
  const start = id.validStart;
  if (!id.accountId || !start) throw new Error("transaction ID has no payer or valid start");
  const nanos = start.nanos.toString().padStart(9, "0");
  return `${id.accountId.toString()}-${start.seconds.toString()}-${nanos}`;
}

export async function buildSignedLedgerMessage(
  spec: LedgerSubmitSpec,
  signer: LedgerSigner,
): Promise<SignedLedgerMessage> {
  const size = Buffer.byteLength(spec.message, "utf8");
  if (size === 0 || size >= MAX_MESSAGE_BYTES) throw new Error(`message is ${size} bytes; must be 1–1023`);
  const payer = AccountId.fromString(entity(spec.payer, "payer"));
  const tx = new TopicMessageSubmitTransaction()
    .setTopicId(TopicId.fromString(entity(spec.topicId, "topic")))
    .setMessage(spec.message)
    .setMaxChunks(1)
    .setTransactionId(TransactionId.withValidStart(payer, Timestamp.fromDate(spec.validStart)))
    .setNodeAccountIds([AccountId.fromString(entity(spec.submitNodeAccountId, "submit node"))])
    .setTransactionValidDuration(spec.validDurationSeconds ?? 120)
    .setMaxTransactionFee(Hbar.fromTinybars((spec.maxFeeTinybar ?? LEDGER_MAX_FEE_TINYBAR).toString()))
    .freeze();
  const publicKey = PublicKey.fromString(signer.publicKey);
  await tx.signWith(publicKey, signer.sign);
  if (!publicKey.verifyTransaction(tx)) throw new Error("the signer's signature does not verify");
  const id = tx.transactionId;
  if (!id) throw new Error("no transaction ID");
  return { bytes: tx.toBytes(), transactionId: mirrorTransactionId(id) };
}

export interface LedgerMessageView {
  topicId: string;
  payer: string;
  message: string;
  nodeAccountIds: string[];
  signedBy: (publicKey: string) => boolean;
}

/** Decodes signed bytes and refuses anything but a single-chunk topic message. */
export function inspectLedgerMessage(bytes: Uint8Array): LedgerMessageView {
  const tx = Transaction.fromBytes(bytes);
  if (!(tx instanceof TopicMessageSubmitTransaction)) throw new Error("not a TopicMessageSubmitTransaction");
  const message = tx.getMessage();
  if (!tx.topicId || !message || !tx.transactionId?.accountId) throw new Error("incomplete topic message");
  if (tx.getRequiredChunks() !== 1) throw new Error("message would be chunked");
  return {
    topicId: tx.topicId.toString(),
    payer: tx.transactionId.accountId.toString(),
    message: Buffer.from(message).toString("utf8"),
    nodeAccountIds: (tx.nodeAccountIds ?? []).map((n) => n.toString()),
    signedBy: (pk) => PublicKey.fromString(pk).verifyTransaction(tx),
  };
}
