/**
 * Sign-in by a wallet-signed challenge (build plan Phase 3 task B2), server side.
 *
 * What `hedera_signMessage` signs and returns in @hashgraph/hedera-wallet-connect 2.1.3
 * (read from apps/web/node_modules/@hashgraph/hedera-wallet-connect/dist):
 * - The dApp sends `{ signerAccountId, message }`, message a plain string (lib/shared/payloads.d.ts
 *   SignMessageParams; lib/wallet/index.js validates both as strings).
 * - The wallet signs `[Buffer.from(prefixMessageToSign(message))]` (lib/shared/utils.js
 *   stringToSignerMessage), where prefixMessageToSign is
 *   `'\x19Hedera Signed Message:\n' + message.length + message`. The length is the JavaScript string
 *   length (UTF-16 code units), the bytes are UTF-8. Our challenge text is ASCII, so both agree.
 * - The result is `{ signatureMap: string }`: a base64 proto.SignatureMap (lib/wallet/index.js
 *   hedera_signMessage, reown/wallets/HIP820Wallet.js hedera_signMessage, lib/shared/utils.js
 *   signatureMapToBase64String). The reown adapter (reown/adapter.js signMessage) hands that same
 *   base64 string back as `signature`. The library's own verifyMessageSignature (lib/shared/utils.js)
 *   decodes it and checks the first sigPair's `ed25519` or `ECDSASecp256k1` bytes.
 * - Each pair comes from PublicKey._toProtobufSignature (node_modules/.pnpm/@hiero-ledger+sdk@2.90.1/
 *   node_modules/@hiero-ledger/sdk/src/PublicKey.js): pubKeyPrefix = the raw public key (32 bytes
 *   Ed25519, 33 bytes compressed secp256k1). Field numbers from @hiero-ledger/proto 2.32.0
 *   services_basic_types.proto: SignatureMap.sigPair = 1; SignaturePair.pubKeyPrefix = 1,
 *   contract = 2, ed25519 = 3, RSA_3072 = 4, ECDSA_384 = 5, ECDSA_secp256k1 = 6.
 * - Ed25519 signs the message bytes directly (@hiero-ledger/cryptography 1.23.0
 *   src/Ed25519PrivateKey.js: `ed25519.sign(bytes, privateKey)`), so node:crypto verifies it as is.
 * - ECDSA secp256k1 signs keccak256(message) with no further hashing, 64-byte r||s, low S
 *   (src/primitive/ecdsa.js: `secp256k1.sign(keccak256(msg), key, { prehash: false })`).
 *   node:crypto has no Keccak-256 and its ECDSA verify always hashes the input, so ECDSA goes through
 *   @restaker/hedera verifyMessageSignature (SDK 2.90.1 PublicKey.verify: keccak256 of the exact
 *   prefixed bytes, 64-byte r||s only). That verify (@noble/curves 2.x, lowS on by default) refuses a
 *   high-S signature; we keep that: the SDK and wallets only make low-S ones, and a challenge is
 *   single use, so malleability buys an attacker nothing anyway.
 * - Ed25519 stays on node:crypto (OpenSSL), unchanged.
 * - Key lists / threshold keys (mirror `_type: "ProtobufEncoded"`) and any other key type are refused
 *   with their own reasons: sign-in proves control of one single key.
 *
 * The account key comes from the raw mirror account record (`key: { _type, key: hex } | null`).
 * The core AccountSchema strips `key`, so the loader must hand over the unparsed record.
 */
import { createPublicKey, randomBytes, verify as cryptoVerify } from "node:crypto";
import { z } from "zod";
import type { StakeNetwork } from "@restaker/core";
import { verifyMessageSignature } from "@restaker/hedera";

export const CHALLENGE_TTL_MS = 5 * 60 * 1000;

/** shard.realm.num, no leading zeros. Alias and EVM-address forms are not accepted. */
export const ACCOUNT_ID_PATTERN = /^(0|[1-9]\d{0,18})\.(0|[1-9]\d{0,18})\.(0|[1-9]\d{0,18})$/;
const DOMAIN_PATTERN = /^[a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])?(?::\d{1,5})?$/;

/** The exact prefix hedera-wallet-connect 2.1.3 adds before signing (lib/shared/utils.js). */
export function prefixMessageToSign(message: string): string {
  return "\x19Hedera Signed Message:\n" + message.length + message;
}

export interface Challenge {
  id: string;
  accountId: string;
  domain: string;
  network: StakeNetwork;
  nonce: string;
  issuedAt: Date;
  expiresAt: Date;
  /** The exact text the wallet is asked to sign (before the wallet adds its prefix). */
  message: string;
}

export interface ChallengeFields {
  accountId: string;
  domain: string;
  network: StakeNetwork;
  nonce: string;
  issuedAt: Date;
  expiresAt: Date;
}

export function buildChallengeMessage(f: ChallengeFields): string {
  return [
    `${f.domain} wants you to sign in to Restaker with your Hedera account:`,
    f.accountId,
    "",
    "Signing proves you control this account. It is not a transaction and costs nothing.",
    "",
    `Network: hedera:${f.network}`,
    `Nonce: ${f.nonce}`,
    `Issued At: ${f.issuedAt.toISOString()}`,
    `Expiration Time: ${f.expiresAt.toISOString()}`,
  ].join("\n");
}

export interface IssueChallengeInput {
  accountId: string;
  domain: string;
  network: StakeNetwork;
  now: Date;
  ttlMs?: number;
}

export function issueChallenge(input: IssueChallengeInput): Challenge {
  if (!ACCOUNT_ID_PATTERN.test(input.accountId)) throw new Error(`not an account ID: ${input.accountId}`);
  if (!DOMAIN_PATTERN.test(input.domain)) throw new Error(`not a lower-case host name: ${input.domain}`);
  const issuedAt = new Date(input.now.getTime());
  const expiresAt = new Date(issuedAt.getTime() + (input.ttlMs ?? CHALLENGE_TTL_MS));
  const fields: ChallengeFields = {
    accountId: input.accountId,
    domain: input.domain,
    network: input.network,
    nonce: randomBytes(16).toString("hex"),
    issuedAt,
    expiresAt,
  };
  return { id: randomBytes(16).toString("base64url"), ...fields, message: buildChallengeMessage(fields) };
}

/**
 * Issued challenges, each usable once. A database can implement this later: `take` must remove and
 * return atomically (e.g. DELETE ... RETURNING), so two concurrent verifications cannot both get it.
 */
export interface ChallengeStore {
  put(challenge: Challenge): Promise<void>;
  /** Removes and returns the challenge; undefined if unknown or already taken. */
  take(id: string): Promise<Challenge | undefined>;
}

export class MemoryChallengeStore implements ChallengeStore {
  private readonly items = new Map<string, Challenge>();
  private readonly now: () => Date;
  private readonly maxEntries: number;

  constructor(opts: { now?: () => Date; maxEntries?: number } = {}) {
    this.now = opts.now ?? (() => new Date());
    this.maxEntries = opts.maxEntries ?? 10_000;
  }

  put(challenge: Challenge): Promise<void> {
    if (this.items.size >= this.maxEntries) this.prune();
    // Still full of live challenges: drop the oldest (Map keeps insertion order).
    while (this.items.size >= this.maxEntries) {
      const oldest = this.items.keys().next();
      if (oldest.done === true) break;
      this.items.delete(oldest.value);
    }
    this.items.set(challenge.id, challenge);
    return Promise.resolve();
  }

  take(id: string): Promise<Challenge | undefined> {
    const c = this.items.get(id);
    this.items.delete(id);
    return Promise.resolve(c);
  }

  get size(): number {
    return this.items.size;
  }

  private prune(): void {
    const t = this.now().getTime();
    for (const [id, c] of this.items) if (c.expiresAt.getTime() <= t) this.items.delete(id);
  }
}

// ---------------------------------------------------------------------------------------------
// SignatureMap protobuf (the `signatureMap` string hedera_signMessage returns)
// ---------------------------------------------------------------------------------------------

export type SignatureKind = "contract" | "ed25519" | "RSA_3072" | "ECDSA_384" | "ECDSASecp256k1";
const KIND_BY_FIELD: Record<number, SignatureKind> = {
  2: "contract",
  3: "ed25519",
  4: "RSA_3072",
  5: "ECDSA_384",
  6: "ECDSASecp256k1",
};

export interface SignaturePair {
  pubKeyPrefix: Uint8Array;
  kind: SignatureKind;
  signature: Uint8Array;
}

export class SignatureFormatError extends Error {}

const MAX_SIGNATURE_MAP_CHARS = 2_048;
const MAX_SIG_PAIRS = 16;
const BASE64_PATTERN = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

class Reader {
  pos = 0;
  readonly buf: Uint8Array;
  constructor(buf: Uint8Array) {
    this.buf = buf;
  }
  done(): boolean {
    return this.pos >= this.buf.length;
  }
  varint(): number {
    let value = 0;
    let scale = 1;
    for (let i = 0; i < 5; i++) {
      const b = this.buf[this.pos++];
      if (b === undefined) throw new SignatureFormatError("truncated varint");
      value += (b & 0x7f) * scale;
      if ((b & 0x80) === 0) return value;
      scale *= 128;
    }
    throw new SignatureFormatError("varint too long");
  }
  bytes(): Uint8Array {
    const len = this.varint();
    if (this.pos + len > this.buf.length) throw new SignatureFormatError("truncated field");
    const out = this.buf.subarray(this.pos, this.pos + len);
    this.pos += len;
    return out;
  }
  skip(wireType: number): void {
    if (wireType === 0) this.varint();
    else if (wireType === 2) this.bytes();
    else if (wireType === 1 || wireType === 5) {
      this.pos += wireType === 1 ? 8 : 4;
      if (this.pos > this.buf.length) throw new SignatureFormatError("truncated field");
    } else throw new SignatureFormatError(`unsupported wire type ${wireType}`);
  }
}

function decodeSignaturePair(buf: Uint8Array): SignaturePair | undefined {
  const r = new Reader(buf);
  let pubKeyPrefix: Uint8Array = new Uint8Array(0);
  let kind: SignatureKind | undefined;
  let signature: Uint8Array = new Uint8Array(0);
  while (!r.done()) {
    const tag = r.varint();
    const field = tag >>> 3;
    const wire = tag & 7;
    const k = KIND_BY_FIELD[field];
    if (field === 1 && wire === 2) pubKeyPrefix = r.bytes();
    else if (k !== undefined && wire === 2) {
      kind = k; // oneof: the last one set wins, as in protobuf
      signature = r.bytes();
    } else r.skip(wire);
  }
  return kind === undefined ? undefined : { pubKeyPrefix, kind, signature };
}

/** Decodes the base64 proto.SignatureMap returned by hedera_signMessage. Throws SignatureFormatError. */
export function decodeSignatureMap(base64: string): SignaturePair[] {
  if (base64.length === 0 || base64.length > MAX_SIGNATURE_MAP_CHARS || !BASE64_PATTERN.test(base64)) {
    throw new SignatureFormatError("signature is not a base64 SignatureMap");
  }
  const r = new Reader(new Uint8Array(Buffer.from(base64, "base64")));
  const pairs: SignaturePair[] = [];
  while (!r.done()) {
    const tag = r.varint();
    if (tag >>> 3 === 1 && (tag & 7) === 2) {
      const pair = decodeSignaturePair(r.bytes());
      if (pair) pairs.push(pair);
      if (pairs.length > MAX_SIG_PAIRS) throw new SignatureFormatError("too many signature pairs");
    } else r.skip(tag & 7);
  }
  if (pairs.length === 0) throw new SignatureFormatError("SignatureMap holds no signature");
  return pairs;
}

const FIELD_BY_KIND: Record<SignatureKind, number> = {
  contract: 2,
  ed25519: 3,
  RSA_3072: 4,
  ECDSA_384: 5,
  ECDSASecp256k1: 6,
};

function varintBytes(n: number): number[] {
  const out: number[] = [];
  let v = n;
  while (v >= 0x80) {
    out.push((v % 0x80) | 0x80);
    v = (v - (v % 0x80)) / 0x80;
  }
  out.push(v);
  return out;
}

function lengthDelimited(field: number, data: Uint8Array): number[] {
  return [...varintBytes((field << 3) | 2), ...varintBytes(data.length), ...data];
}

/** Encodes a SignatureMap the way signatureMapToBase64String does (for tests and clients). */
export function encodeSignatureMap(pairs: readonly SignaturePair[]): string {
  const out: number[] = [];
  for (const p of pairs) {
    const pair = [
      ...lengthDelimited(1, p.pubKeyPrefix),
      ...lengthDelimited(FIELD_BY_KIND[p.kind], p.signature),
    ];
    out.push(...lengthDelimited(1, new Uint8Array(pair)));
  }
  return Buffer.from(out).toString("base64");
}

// ---------------------------------------------------------------------------------------------
// Mirror account key and signature verification
// ---------------------------------------------------------------------------------------------

/** The part of a raw mirror /api/v1/accounts/{id} record sign-in needs. Other fields are ignored. */
export const MirrorAccountKeySchema = z.object({
  account: z.string(),
  deleted: z.boolean(),
  key: z
    .object({
      _type: z.string(),
      key: z.string().regex(/^(?:[0-9a-f]{2})+$/i),
    })
    .nullable(),
});
export type MirrorAccountKey = z.infer<typeof MirrorAccountKeySchema>;

export type VerifyFailureReason =
  | "unknown_challenge"
  | "challenge_expired"
  | "message_mismatch"
  | "malformed_signature"
  | "account_unavailable"
  | "account_record_invalid"
  | "account_mismatch"
  | "account_deleted"
  | "account_has_no_key"
  | "key_list_not_supported"
  | "unsupported_key_type"
  | "bad_signature";

export interface VerifyFailure {
  ok: false;
  reason: VerifyFailureReason;
  message: string;
}
/** The single-key account types sign-in accepts, as the mirror names them in `key._type`. */
export type SignInKeyType = "ED25519" | "ECDSA_SECP256K1";
export type KeyCheckResult = { ok: true; keyType: SignInKeyType } | VerifyFailure;
export type VerifyResult =
  { ok: true; accountId: string; keyType: SignInKeyType; challenge: Challenge } | VerifyFailure;

const fail = (reason: VerifyFailureReason, message: string): VerifyFailure => ({
  ok: false,
  reason,
  message,
});

function startsWith(full: Uint8Array, prefix: Uint8Array): boolean {
  if (prefix.length > full.length) return false;
  for (let i = 0; i < prefix.length; i++) if (full[i] !== prefix[i]) return false;
  return true;
}

function ed25519Verify(rawPublicKey: Uint8Array, data: Uint8Array, signature: Uint8Array): boolean {
  if (rawPublicKey.length !== 32 || signature.length !== 64) return false;
  try {
    const key = createPublicKey({
      key: { kty: "OKP", crv: "Ed25519", x: Buffer.from(rawPublicKey).toString("base64url") },
      format: "jwk",
    });
    return cryptoVerify(null, data, key, signature);
  } catch {
    return false;
  }
}

/**
 * Checks that `pairs` hold a valid signature of the prefixed `message` by the account's key. Pairs
 * whose pubKeyPrefix is not a prefix of the account key are ignored, as Hedera does.
 */
export function verifyAccountSignature(
  record: unknown,
  accountId: string,
  message: string,
  pairs: readonly SignaturePair[],
): KeyCheckResult {
  const parsed = MirrorAccountKeySchema.safeParse(record);
  if (!parsed.success) return fail("account_record_invalid", "the mirror account record has no readable key");
  const acct = parsed.data;
  if (acct.account !== accountId) {
    return fail("account_mismatch", `asked for ${accountId}, the mirror answered ${acct.account}`);
  }
  if (acct.deleted) return fail("account_deleted", `${accountId} is deleted`);
  if (acct.key === null)
    return fail("account_has_no_key", `${accountId} has no key, so nobody can sign for it`);
  const keyHex = acct.key.key;
  const rawKey = new Uint8Array(Buffer.from(keyHex, "hex"));
  let keyType: SignInKeyType;
  let pairKind: SignatureKind;
  let check: (data: Uint8Array, signature: Uint8Array) => boolean;
  switch (acct.key._type) {
    case "ED25519":
      keyType = "ED25519";
      pairKind = "ed25519";
      check = (data, signature) => ed25519Verify(rawKey, data, signature);
      break;
    case "ECDSA_SECP256K1":
      keyType = "ECDSA_SECP256K1";
      pairKind = "ECDSASecp256k1";
      check = (data, signature) => verifyMessageSignature(keyHex, "ECDSA_SECP256K1", data, signature);
      break;
    case "ProtobufEncoded":
      return fail(
        "key_list_not_supported",
        `${accountId} is controlled by a key list or threshold key; sign-in supports single-key accounts only`,
      );
    default:
      return fail(
        "unsupported_key_type",
        `${accountId} has a key of type ${acct.key._type}; sign-in supports Ed25519 and ECDSA secp256k1 keys`,
      );
  }
  const data = new Uint8Array(Buffer.from(prefixMessageToSign(message), "utf8"));
  const ok = pairs.some(
    (p) => p.kind === pairKind && startsWith(rawKey, p.pubKeyPrefix) && check(data, p.signature),
  );
  if (!ok) return fail("bad_signature", `no valid signature by the key of ${accountId}`);
  return { ok: true, keyType };
}

export interface VerifyChallengeInput {
  challengeId: string;
  /** The base64 SignatureMap from hedera_signMessage. */
  signature: string;
  /** Optional: the text the client had signed; if given it must equal the issued text exactly. */
  message?: string;
}

export interface VerifyChallengeDeps {
  store: ChallengeStore;
  /** Returns the raw mirror account record (with `key`), e.g. parseMirrorJson of /api/v1/accounts/{id}. */
  loadAccount: (accountId: string) => Promise<unknown>;
  now: () => Date;
}

/**
 * Verifies a signed challenge. The challenge is consumed by the first attempt, whatever its outcome:
 * a failed attempt needs a new challenge.
 */
export async function verifyChallengeResponse(
  input: VerifyChallengeInput,
  deps: VerifyChallengeDeps,
): Promise<VerifyResult> {
  const challenge = await deps.store.take(input.challengeId);
  if (!challenge) return fail("unknown_challenge", "challenge unknown or already used");
  if (deps.now().getTime() >= challenge.expiresAt.getTime()) {
    return fail("challenge_expired", `challenge expired at ${challenge.expiresAt.toISOString()}`);
  }
  if (input.message !== undefined && input.message !== challenge.message) {
    return fail("message_mismatch", "the signed text is not the issued challenge text");
  }
  let pairs: SignaturePair[];
  try {
    pairs = decodeSignatureMap(input.signature);
  } catch (err) {
    if (err instanceof SignatureFormatError) return fail("malformed_signature", err.message);
    throw err;
  }
  let record: unknown;
  try {
    record = await deps.loadAccount(challenge.accountId);
  } catch {
    return fail("account_unavailable", `could not read ${challenge.accountId} from the mirror`);
  }
  const checked = verifyAccountSignature(record, challenge.accountId, challenge.message, pairs);
  if (!checked.ok) return checked;
  return { ok: true, accountId: challenge.accountId, keyType: checked.keyType, challenge };
}
