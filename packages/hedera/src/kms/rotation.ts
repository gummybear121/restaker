import {
  AccountId,
  AccountUpdateTransaction,
  Hbar,
  KeyList,
  PublicKey,
  Timestamp,
  Transaction,
  TransactionId,
  type Key,
} from "@hiero-ledger/sdk";
import { parseMirrorJson } from "@restaker/core";
import { z } from "zod";
import { mirrorTransactionId, type LedgerSigner } from "../tx/ledger-message.ts";
import { agentKeyListTx } from "./bootstrap.ts";

/**
 * Operator key rotation (build plan Phase 4, task B2; Section 3.6). The agent account's key is a KeyList
 * threshold 1 of {KMS operator key, offline recovery key} (bootstrap.ts). Rotation is one CryptoUpdate
 * of the same account that sets the key to 1 of {NEW operator key, recovery key}: the account ID does
 * not change.
 *
 * Signatures the network requires (CryptoUpdateHandler): the payer's key, the account's current key
 * (a key change), and the new key. The account pays, so the first two are the current 1-of-2 key and the
 * recovery key satisfies both. The recovery key is also in the new list, so on its own it would satisfy
 * the new key too; this module still requires the new operator key to sign, so the rotation proves the
 * new KMS key can sign before it becomes the operator. The old operator key is not needed: rotation
 * must work when the old key is compromised or disabled.
 *
 * Signers are LedgerSigners: KMS (kmsSigner), the offline recovery signer, or on testnet an in-memory
 * SDK key. Nothing here holds a private key.
 */
export class RotationError extends Error {
  override name = "RotationError";
}

/** Fee ceiling for the CryptoUpdate (1 HBAR); the real fee is a fraction of a cent. */
export const ROTATION_MAX_FEE_TINYBAR = 100_000_000n;

export interface OperatorRotationKeys {
  /** The agent account (pays and is updated). */
  accountId: string;
  /** The operator key being replaced (DER). */
  oldOperatorKey: string;
  /** The new KMS operator key (DER). */
  newOperatorKey: string;
  /** The offline recovery key (DER); stays in the list. */
  recoveryKey: string;
}

export interface OperatorRotationSpec extends OperatorRotationKeys {
  validStart: Date;
  nodeAccountIds: readonly string[];
  maxFeeTinybar?: bigint;
  validDurationSeconds?: number;
  memo?: string;
}

const der = (key: string, what: string): string => {
  try {
    return PublicKey.fromString(key).toStringDer();
  } catch {
    throw new RotationError(`${what} is not a public key: ${key}`);
  }
};

/** The three keys in Hedera DER form, after refusing any two that are equal. */
export function rotationKeys(k: OperatorRotationKeys): { old: string; next: string; recovery: string } {
  const old = der(k.oldOperatorKey, "old operator key");
  const next = der(k.newOperatorKey, "new operator key");
  const recovery = der(k.recoveryKey, "recovery key");
  if (next === old)
    throw new RotationError("the new operator key is the current operator key: nothing to rotate");
  if (next === recovery) throw new RotationError("the new operator key must differ from the recovery key");
  if (old === recovery)
    throw new RotationError("the old operator key equals the recovery key: not an agent key list");
  if (!/^\d+\.\d+\.\d+$/.test(k.accountId))
    throw new RotationError(`account ID must be 0.0.x: ${k.accountId}`);
  return { old, next, recovery };
}

/**
 * The CryptoUpdate, frozen and unsigned: account = payer = the agent account, key = 1 of [new operator,
 * recovery] (bootstrap's agentKeyListTx, so the list has the same shape and order), nothing else set.
 */
export function operatorRotationTx(spec: OperatorRotationSpec): AccountUpdateTransaction {
  const { next, recovery } = rotationKeys(spec);
  if (spec.nodeAccountIds.length === 0) throw new RotationError("at least one node account ID is required");
  const tx = agentKeyListTx(spec.accountId, next, recovery)
    .setTransactionId(
      TransactionId.withValidStart(AccountId.fromString(spec.accountId), Timestamp.fromDate(spec.validStart)),
    )
    .setNodeAccountIds(spec.nodeAccountIds.map((n) => AccountId.fromString(n)))
    .setMaxTransactionFee(Hbar.fromTinybars((spec.maxFeeTinybar ?? ROTATION_MAX_FEE_TINYBAR).toString()))
    .setTransactionValidDuration(spec.validDurationSeconds ?? 120);
  if (spec.memo !== undefined) tx.setTransactionMemo(spec.memo);
  return tx.freeze();
}

export interface RotationSigners {
  recovery: LedgerSigner;
  newOperator: LedgerSigner;
}

export interface RequiredSignature {
  role: "payer" | "current key" | "new key";
  key: string;
  /** Keys that signed and are members of this key (threshold 1: any one of them is enough). */
  satisfiedBy: string[];
}

export interface RotationView {
  transactionId: string;
  accountId: string;
  payer: string;
  newKey: { threshold: number; keys: string[] };
  nodeAccountIds: string[];
  maxFeeTinybar: string;
  /** Public keys (DER) whose signature is on every node's copy of the body and verifies. */
  signedBy: string[];
  required: RequiredSignature[];
}

/** Public keys with a signature on every node's copy of the body. */
function signerKeys(tx: Transaction): PublicKey[] {
  const perNode: Map<string, PublicKey>[] = [];
  for (const byTx of tx.getSignatures().values()) {
    const m = new Map<string, PublicKey>();
    for (const pairs of byTx.values()) for (const pk of pairs.keys()) m.set(pk.toStringDer(), pk);
    perNode.push(m);
  }
  const [first, ...rest] = perNode;
  if (!first) return [];
  return [...first].filter(([k]) => rest.every((m) => m.has(k))).map(([, pk]) => pk);
}

/**
 * Reads rotation bytes back as the network would decode them and refuses anything but the expected
 * rotation: a CryptoUpdate of this account, paid by it, setting only the key to exactly 1 of {new
 * operator, recovery}, with valid signatures from the recovery key AND the new operator key.
 */
export function inspectOperatorRotation(bytes: Uint8Array, expected: OperatorRotationKeys): RotationView {
  const { old, next, recovery } = rotationKeys(expected);
  const tx = Transaction.fromBytes(bytes);
  if (!(tx instanceof AccountUpdateTransaction))
    throw new RotationError("not a CryptoUpdate (AccountUpdateTransaction)");
  const id = tx.transactionId;
  if (!id?.accountId) throw new RotationError("no transaction ID");
  const account = tx.accountId?.toString();
  if (account !== expected.accountId)
    throw new RotationError(`updates ${account ?? "no account"}, expected ${expected.accountId}`);
  if (id.accountId.toString() !== expected.accountId)
    throw new RotationError(`payer is ${id.accountId.toString()}; the rotated account must pay`);

  const key = tx.key;
  if (!(key instanceof KeyList) || key.threshold !== 1)
    throw new RotationError("new key is not a KeyList with threshold 1");
  const members = key.toArray();
  const memberDers = members.map((k) => (k instanceof PublicKey ? k.toStringDer() : "(nested key)"));
  if (memberDers.length !== 2 || !memberDers.includes(next) || !memberDers.includes(recovery))
    throw new RotationError(`new key must be 1 of [new operator, recovery]; got [${memberDers.join(", ")}]`);
  if (memberDers.includes(old)) throw new RotationError("the old operator key is still in the new key list");

  const changed = [
    tx.receiverSignatureRequired !== null && "receiverSignatureRequired",
    tx.proxyAccountId !== null && "proxyAccountId",
    tx.autoRenewPeriod !== null && "autoRenewPeriod",
    tx.expirationTime !== null && "expirationTime",
    tx.accountMemo !== null && "accountMemo",
    tx.maxAutomaticTokenAssociations !== null && "maxAutomaticTokenAssociations",
    tx.stakedAccountId !== null && "stakedAccountId",
    tx.stakedNodeId !== null && "stakedNodeId",
    tx.declineStakingRewards !== null && "declineStakingRewards",
    tx.hooksToCreate.length > 0 && "hooksToCreate",
    tx.hooksToDelete.length > 0 && "hooksToDelete",
  ].filter((f): f is string => typeof f === "string");
  if (changed.length > 0)
    throw new RotationError(`a rotation changes only the key; also sets ${changed.join(", ")}`);

  const signed = signerKeys(tx)
    .filter((pk) => pk.verifyTransaction(tx))
    .map((pk) => pk.toStringDer())
    .sort();
  if (!signed.includes(recovery))
    throw new RotationError("the recovery key has not signed (or its signature does not verify)");
  if (!signed.includes(next))
    throw new RotationError(
      "the new operator key has not signed (or its signature does not verify): the new key must sign",
    );

  const current = [old, recovery];
  const among = (keys: string[]) => signed.filter((k) => keys.includes(k));
  return {
    transactionId: mirrorTransactionId(id),
    accountId: account,
    payer: id.accountId.toString(),
    newKey: { threshold: 1, keys: memberDers },
    nodeAccountIds: (tx.nodeAccountIds ?? []).map((n) => n.toString()),
    maxFeeTinybar: tx.maxTransactionFee?.toTinybars().toString() ?? "0",
    signedBy: signed,
    required: [
      { role: "payer", key: `threshold 1 of [${current.join(", ")}]`, satisfiedBy: among(current) },
      { role: "current key", key: `threshold 1 of [${current.join(", ")}]`, satisfiedBy: among(current) },
      { role: "new key", key: `threshold 1 of [${memberDers.join(", ")}]`, satisfiedBy: among(memberDers) },
    ],
  };
}

export interface SignedRotation {
  bytes: Uint8Array;
  transactionId: string;
  view: RotationView;
}

/** Builds and signs the rotation with the recovery key and the new operator key, then inspects it. */
export async function signOperatorRotation(
  spec: OperatorRotationSpec,
  signers: RotationSigners,
): Promise<SignedRotation> {
  const { next, recovery } = rotationKeys(spec);
  if (der(signers.recovery.publicKey, "recovery signer") !== recovery)
    throw new RotationError("the recovery signer's public key is not the recovery key");
  if (der(signers.newOperator.publicKey, "new operator signer") !== next)
    throw new RotationError("the new operator signer's public key is not the new operator key");
  const tx = operatorRotationTx(spec);
  for (const s of [signers.recovery, signers.newOperator]) {
    const pk = PublicKey.fromString(s.publicKey);
    await tx.signWith(pk, s.sign);
    if (!pk.verifyTransaction(tx))
      throw new RotationError(`signature by ${pk.toStringDer()} does not verify`);
  }
  const bytes = tx.toBytes();
  const view = inspectOperatorRotation(bytes, spec);
  return { bytes, transactionId: view.transactionId, view };
}

// ---------------------------------------------------------------------------------------------
// Keys as the mirror shows them

/**
 * A key in plain form. Single keys are Hedera DER strings (PublicKey.toStringDer). The mirror shows a
 * single key as {_type: ED25519 | ECDSA_SECP256K1, key: raw hex} and anything else as
 * {_type: ProtobufEncoded, key: hex of the protobuf `Key` message}.
 */
export type KeyShape =
  | { type: "ED25519" | "ECDSA_SECP256K1"; der: string }
  | { type: "threshold"; threshold: number; keys: KeyShape[] }
  | { type: "keylist"; keys: KeyShape[] };

export const MirrorKeySchema = z.object({
  _type: z.string(),
  key: z.string().regex(/^(?:[0-9a-fA-F]{2})*$/),
});
export type MirrorKey = z.infer<typeof MirrorKeySchema>;

/** The fields of GET /api/v1/accounts/{id} the rotation evidence reads. */
export const MirrorAccountKeySchema = z.object({
  account: z.string().regex(/^\d+\.\d+\.\d+$/),
  deleted: z.boolean(),
  key: MirrorKeySchema.nullable(),
});

const MAX_KEY_DEPTH = 16;

function single(type: "ED25519" | "ECDSA_SECP256K1", raw: Uint8Array): KeyShape {
  if (type === "ED25519" && raw.length !== 32) throw new RotationError(`ED25519 key of ${raw.length} bytes`);
  if (type === "ECDSA_SECP256K1" && raw.length !== 33)
    throw new RotationError(`ECDSA_SECP256K1 key of ${raw.length} bytes (compressed is 33)`);
  const pk = type === "ED25519" ? PublicKey.fromBytesED25519(raw) : PublicKey.fromBytesECDSA(raw);
  return { type, der: pk.toStringDer() };
}

interface Reader {
  buf: Uint8Array;
  pos: number;
  end: number;
}

function varint(r: Reader): number {
  let v = 0;
  for (let i = 0; i < 5; i++) {
    if (r.pos >= r.end) throw new RotationError("truncated varint in key");
    const b = r.buf[r.pos++] ?? 0;
    v += (b & 0x7f) * 2 ** (7 * i);
    if ((b & 0x80) === 0) {
      if (v > 0xffffffff) throw new RotationError("varint in key does not fit 32 bits");
      return v;
    }
  }
  throw new RotationError("varint in key longer than 5 bytes");
}

/** Reads fields of one message: calls `on(field, wire, sub)` with a sub-reader for length-delimited ones. */
function fields(r: Reader, on: (field: number, wire: number, value: Reader | number) => void): void {
  while (r.pos < r.end) {
    const t = varint(r);
    const field = Math.floor(t / 8);
    const wire = t % 8;
    if (field === 0) throw new RotationError("field number 0 in key");
    if (wire === 0) on(field, wire, varint(r));
    else if (wire === 2) {
      const n = varint(r);
      if (n > r.end - r.pos) throw new RotationError("key field runs past the end");
      on(field, wire, { buf: r.buf, pos: r.pos, end: r.pos + n });
      r.pos += n;
    } else throw new RotationError(`unexpected wire type ${wire} in key`);
  }
}

const bytesOf = (r: Reader) => r.buf.subarray(r.pos, r.end);

function decodeKeyList(r: Reader, depth: number): KeyShape[] {
  const keys: KeyShape[] = [];
  fields(r, (field, wire, v) => {
    if (field !== 1 || wire !== 2 || typeof v === "number")
      throw new RotationError(`unexpected KeyList field ${field}`);
    keys.push(decodeKey(v, depth + 1));
  });
  return keys;
}

function decodeKey(r: Reader, depth: number): KeyShape {
  if (depth > MAX_KEY_DEPTH) throw new RotationError("key nested too deep");
  let out: KeyShape | undefined;
  fields(r, (field, wire, v) => {
    if (out) throw new RotationError("Key message sets more than one key");
    if (wire !== 2 || typeof v === "number")
      throw new RotationError(`Key field ${field} is not length-delimited`);
    if (field === 2) out = single("ED25519", bytesOf(v));
    else if (field === 7) out = single("ECDSA_SECP256K1", bytesOf(v));
    else if (field === 6) out = { type: "keylist", keys: decodeKeyList(v, depth) };
    else if (field === 5) {
      let threshold = 0;
      let keys: KeyShape[] = [];
      fields(v, (f, w, x) => {
        if (f === 1 && w === 0 && typeof x === "number") threshold = x;
        else if (f === 2 && w === 2 && typeof x !== "number") keys = decodeKeyList(x, depth);
        else throw new RotationError(`unexpected ThresholdKey field ${f}`);
      });
      out = { type: "threshold", threshold, keys };
    } else throw new RotationError(`unsupported key kind (Key field ${field})`);
  });
  if (!out) throw new RotationError("empty Key message");
  return out;
}

/** Strict decoder for a protobuf `Key` (ed25519, ECDSA_secp256k1, thresholdKey, keyList only). */
export function decodeKeyProtobuf(bytes: Uint8Array): KeyShape {
  return decodeKey({ buf: bytes, pos: 0, end: bytes.length }, 0);
}

export function decodeMirrorKey(key: MirrorKey): KeyShape {
  const raw = Buffer.from(key.key, "hex");
  switch (key._type) {
    case "ED25519":
    case "ECDSA_SECP256K1":
      return single(key._type, raw);
    case "ProtobufEncoded":
      return decodeKeyProtobuf(raw);
    default:
      throw new RotationError(`unsupported mirror key type ${key._type}`);
  }
}

/** An SDK key in plain form. */
export function keyShapeOf(key: Key): KeyShape {
  if (key instanceof PublicKey)
    return { type: key.type === "secp256k1" ? "ECDSA_SECP256K1" : "ED25519", der: key.toStringDer() };
  if (key instanceof KeyList) {
    const keys = key.toArray().map(keyShapeOf);
    return key.threshold === null
      ? { type: "keylist", keys }
      : { type: "threshold", threshold: key.threshold, keys };
  }
  throw new RotationError(`unsupported key ${key.constructor.name}`);
}

function varintBytes(n: number): number[] {
  const out: number[] = [];
  let v = n;
  while (v >= 0x80) {
    out.push((v % 0x80) | 0x80);
    v = Math.floor(v / 0x80);
  }
  out.push(v);
  return out;
}

const lenField = (tag: number, body: Uint8Array): number[] => [tag, ...varintBytes(body.length), ...body];

/** Protobuf `Key` bytes for a key shape: what the network stores and the mirror shows hex-encoded. */
export function encodeKeyProtobuf(shape: KeyShape): Uint8Array {
  const list = (keys: KeyShape[]) =>
    Uint8Array.from(keys.flatMap((k) => lenField(0x0a, encodeKeyProtobuf(k))));
  switch (shape.type) {
    case "ED25519":
      return Uint8Array.from(lenField(0x12, PublicKey.fromString(shape.der).toBytesRaw()));
    case "ECDSA_SECP256K1":
      return Uint8Array.from(lenField(0x3a, PublicKey.fromString(shape.der).toBytesRaw()));
    case "keylist":
      return Uint8Array.from(lenField(0x32, list(shape.keys)));
    case "threshold": {
      const body = [
        ...(shape.threshold > 0 ? [0x08, ...varintBytes(shape.threshold)] : []),
        ...lenField(0x12, list(shape.keys)),
      ];
      return Uint8Array.from(lenField(0x2a, Uint8Array.from(body)));
    }
  }
}

/** The `key` object the mirror shows for this key. */
export function mirrorKeyOf(shape: KeyShape): MirrorKey {
  if ("der" in shape)
    return {
      _type: shape.type,
      key: Buffer.from(PublicKey.fromString(shape.der).toBytesRaw()).toString("hex"),
    };
  return { _type: "ProtobufEncoded", key: Buffer.from(encodeKeyProtobuf(shape)).toString("hex") };
}

export function describeKeyShape(k: KeyShape): string {
  if ("der" in k) return k.der;
  const inner = k.keys.map(describeKeyShape).join(", ");
  return k.type === "threshold" ? `threshold ${k.threshold} of [${inner}]` : `all of [${inner}]`;
}

/** True when the key is exactly threshold 1 of the two given single keys (either order). */
export function isOneOfTwo(k: KeyShape, a: string, b: string): boolean {
  if (k.type !== "threshold" || k.threshold !== 1 || k.keys.length !== 2) return false;
  const ders = k.keys.map((x) => ("der" in x ? x.der : "")).sort();
  return JSON.stringify(ders) === JSON.stringify([der(a, "key"), der(b, "key")].sort());
}

const keyMembers = (k: KeyShape): string[] => ("der" in k ? [k.der] : k.keys.flatMap(keyMembers));

// ---------------------------------------------------------------------------------------------
// Evidence

export interface RotationObservations extends OperatorRotationKeys {
  /** Mirror account JSON (GET /api/v1/accounts/{id}) read before the rotation. */
  before?: string;
  /** The same, read after the rotation reached consensus. */
  after?: string;
  /** Result of the rotation CryptoUpdate (receipt or mirror record). */
  rotationResult?: string;
  /** Status of a transfer from the account signed only by the OLD operator key (after rotation). */
  oldOperatorProbe?: string;
  /** Status of a transfer from the account signed only by the NEW operator key (after rotation). */
  newOperatorProbe?: string;
}

export interface RotationCheck {
  check: string;
  ok: boolean;
  detail: string;
}

export interface RotationVerdict {
  passed: boolean;
  checks: RotationCheck[];
}

interface AccountRead {
  account?: z.infer<typeof MirrorAccountKeySchema>;
  key?: KeyShape;
  error?: string;
}

function readAccount(text: string | undefined, label: string): AccountRead {
  if (text === undefined) return { error: `no ${label} mirror read` };
  try {
    const a = MirrorAccountKeySchema.parse(parseMirrorJson(text));
    if (!a.key) return { account: a, error: `${label}: the account has no key` };
    return { account: a, key: decodeMirrorKey(a.key) };
  } catch (err) {
    return { error: `${label}: ${err instanceof Error ? err.message : String(err)}` };
  }
}

/**
 * The B2 pass rule, from mirror reads and statuses: the same account ID before and after; its key was
 * 1 of {old, recovery} and is now 1 of {new, recovery}; the rotation succeeded; the old operator key can
 * no longer sign for the account (INVALID_SIGNATURE) and the new one can (SUCCESS).
 */
export function evaluateOperatorRotation(o: RotationObservations): RotationVerdict {
  const { old, next, recovery } = rotationKeys(o);
  const checks: RotationCheck[] = [];
  const add = (check: string, ok: boolean, detail: string) => checks.push({ check, ok, detail });

  const before = readAccount(o.before, "before");
  add(
    "before: key is 1 of {old operator, recovery}",
    before.account?.account === o.accountId && !!before.key && isOneOfTwo(before.key, old, recovery),
    before.account && before.key
      ? `${before.account.account}: ${describeKeyShape(before.key)}`
      : (before.error ?? ""),
  );
  add("rotation CryptoUpdate succeeded", o.rotationResult === "SUCCESS", o.rotationResult ?? "not sent");
  const after = readAccount(o.after, "after");
  add(
    "after: same account ID, not deleted",
    before.account?.account === o.accountId &&
      after.account?.account === o.accountId &&
      !after.account.deleted,
    after.account
      ? `before ${before.account?.account ?? "unread"}, after ${after.account.account}, deleted=${after.account.deleted}`
      : (after.error ?? ""),
  );
  add(
    "after: key is 1 of {new operator, recovery}",
    !!after.key && isOneOfTwo(after.key, next, recovery),
    after.key ? describeKeyShape(after.key) : (after.error ?? ""),
  );
  add(
    "after: old operator key is gone from the key",
    !!after.key && !keyMembers(after.key).includes(old),
    after.key ? `members: ${keyMembers(after.key).length}` : (after.error ?? ""),
  );
  add(
    "old operator key can no longer sign (INVALID_SIGNATURE)",
    o.oldOperatorProbe === "INVALID_SIGNATURE",
    o.oldOperatorProbe ?? "not sent",
  );
  add("new operator key signs (SUCCESS)", o.newOperatorProbe === "SUCCESS", o.newOperatorProbe ?? "not sent");
  return { passed: checks.every((c) => c.ok), checks };
}
