import { z } from "zod";

/**
 * HCS ledger message schema v1 (build plan Section 4.3). One JSON line per message, under 1,024
 * bytes so nothing is chunked. Amounts are tinybar as decimal strings. `id` is unique and is the
 * idempotency key of the outbox. `pd` is the staking period (UTC epoch day).
 */

export const MAX_MESSAGE_BYTES = 1024;

const amount = z.string().regex(/^-?\d+$/, "tinybar as an integer string");
const sha256 = z.string().regex(/^[0-9a-f]{64}$/);
const accountId = z.string().regex(/^\d+\.\d+\.\d+$/);
const txId = z.string().regex(/^\d+\.\d+\.\d+-\d+-\d+$/);
const holder = z.union([accountId, z.string().regex(/^h:[0-9a-f]{16,64}$/)]); // account or salted hash

const common = {
  p: z.literal("restaker"),
  v: z.literal(1),
  id: z.string().min(1).max(64),
  pd: z.number().int().nonnegative(),
  ts: z.iso.datetime(),
};

export const LedgerMessageSchema = z.discriminatedUnion("t", [
  z.object({
    ...common,
    t: z.literal("algo"),
    algo: z.string(),
    params: z.record(z.string(), z.union([z.string(), z.number()])),
    codeHash: z.string(),
  }),
  z.object({
    ...common,
    t: z.literal("snapshot"),
    R: amount,
    T: amount,
    b: z.string(),
    nodes: z.number().int(),
    sha: sha256,
    src: z.string(),
  }),
  z.object({
    ...common,
    t: z.literal("decision"),
    c: holder,
    from: z.number().int(),
    to: z.number().int(),
    b: amount,
    rFrom: amount,
    rTo: amount,
    gainDay: amount,
    forfeit: amount,
    snap: sha256,
    algo: z.string(),
  }),
  z.object({
    ...common,
    t: z.literal("decision_set"),
    root: sha256,
    count: z.number().int(),
    algo: z.string(),
  }),
  z.object({
    ...common,
    t: z.literal("move_executed"),
    c: holder,
    from: z.number().int(),
    to: z.number().int(),
    /**
     * The holder's move transaction. Optional since a transaction ID starts with the payer's account,
     * which would re-identify a holder published as a salted hash: present only when `c` is the account
     * ID. Earlier messages, which all carry it, decode unchanged.
     */
    tx: txId.optional(),
    dec: z.string(),
  }),
  z.object({
    ...common,
    t: z.literal("payout_trigger"),
    c: holder,
    tx: txId,
    reason: z.enum(["pre_assessment", "stale_365"]),
  }),
  z.object({
    ...common,
    t: z.literal("allowance"),
    c: holder,
    cap: amount,
    state: z.enum(["granted", "changed", "revoked"]),
  }),
  z.object({
    ...common,
    t: z.literal("fee_assessed"),
    c: holder,
    pdFrom: z.number().int(),
    pdTo: z.number().int(),
    extra: amount,
    forfeitNet: amount,
    rate: z.string(),
    fee: amount,
    basis: z.array(sha256).max(10),
    /** Periods of the snapshots the basis covers (inclusive). Optional: absent on older messages. */
    basisFrom: z.number().int().optional(),
    basisTo: z.number().int().optional(),
  }),
  z.object({ ...common, t: z.literal("fee_collected"), c: holder, fee: amount, tx: txId, asm: z.string() }),
  z.object({
    ...common,
    t: z.literal("cost"),
    kind: z.enum(["hcs", "hedera_fee", "x402_inference", "mirror_api", "infra_offchain", "registry"]),
    amt: amount,
    cur: z.enum(["tinybar", "usd_micros"]),
    tx: txId.optional(),
    inv: sha256.optional(),
  }),
  z.object({
    ...common,
    t: z.literal("capital"),
    amt: amount,
    from: accountId,
    tx: txId,
    note: z.string().max(140),
  }),
  z.object({
    ...common,
    t: z.literal("pnl_daily"),
    rev: amount,
    cost: amount,
    net: amount,
    cumRev: amount,
    cumCost: amount,
  }),
  z.object({
    ...common,
    t: z.literal("correction"),
    ref: z.string(),
    reason: z.string().max(200),
    refundTx: txId,
    /**
     * Added after v1 shipped, optional so earlier messages decode unchanged: tinybar refunded to the
     * holder by `refundTx`, positive. It reduces revenue in the correction's period (see ledger/pnl.ts).
     * Absent means the correction moves no money that the P&L counts.
     */
    amt: amount.optional(),
  }),
]);

export type LedgerMessage = z.infer<typeof LedgerMessageSchema>;
export type LedgerMessageType = LedgerMessage["t"];

export class LedgerMessageTooLargeError extends Error {
  override name = "LedgerMessageTooLargeError";
}

/** Validates and serialises one message as a single JSON line; throws if it would be chunked. */
export function encodeLedgerMessage(msg: LedgerMessage): string {
  const parsed = LedgerMessageSchema.parse(msg);
  const line = JSON.stringify(parsed);
  const bytes = Buffer.byteLength(line, "utf8");
  if (bytes >= MAX_MESSAGE_BYTES) {
    throw new LedgerMessageTooLargeError(
      `${parsed.t} message is ${bytes} bytes; the limit is ${MAX_MESSAGE_BYTES - 1}`,
    );
  }
  return line;
}

export function decodeLedgerMessage(line: string): LedgerMessage {
  return LedgerMessageSchema.parse(JSON.parse(line));
}
