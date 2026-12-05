import { proto } from "@hiero-ledger/proto";
import { base64ToBytes } from "@restaker/core";

/**
 * Plain view of a decoded protobufjs message: only fields that were on the wire (decoders set them as
 * own properties), int64 as decimal strings, bytes as hex. Empty repeated fields are dropped.
 */
export function wireFields(value: unknown): unknown {
  if (value === null || typeof value !== "object") return value;
  if (value instanceof Uint8Array) return Buffer.from(value).toString("hex");
  if ("low" in value && "high" in value && "unsigned" in value) return String(value);
  if (Array.isArray(value)) return value.map(wireFields);
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value)) {
    if (Array.isArray(v) && v.length === 0) continue;
    out[k] = wireFields(v);
  }
  return out;
}

/** Decodes TransactionList base64 with the proto version SDK 2.90.1 uses. */
export function decodeTransactionList(b64: string): {
  bodies: Record<string, unknown>[];
  sigMaps: unknown[];
} {
  const list = proto.TransactionList.decode(base64ToBytes(b64));
  const bodies: Record<string, unknown>[] = [];
  const sigMaps: unknown[] = [];
  for (const tx of list.transactionList) {
    if (!tx.signedTransactionBytes) throw new Error("transaction without signedTransactionBytes");
    const signed = proto.SignedTransaction.decode(tx.signedTransactionBytes);
    if (!signed.bodyBytes) throw new Error("signed transaction without bodyBytes");
    bodies.push(wireFields(proto.TransactionBody.decode(signed.bodyBytes)) as Record<string, unknown>);
    sigMaps.push(wireFields(signed.sigMap));
  }
  return { bodies, sigMaps };
}
