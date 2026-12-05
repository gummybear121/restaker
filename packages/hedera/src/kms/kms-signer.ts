import { keccak_256 } from "@noble/hashes/sha3.js";
import type { LedgerSigner } from "../tx/ledger-message.ts";

/**
 * AWS KMS signing for Hedera (build plan Section 3.6, gating test V11). The private key never leaves
 * KMS; this module only shapes what goes in and what comes out.
 *
 *  - Ed25519 (default): key spec ECC_NIST_EDWARDS25519, ED25519_SHA_512 with MessageType RAW. That is
 *    pure Ed25519 over the body bytes, which is what Hedera verifies.
 *  - ECDSA secp256k1 (alternative): Hedera verifies over keccak256(body). So: keccak256 locally, KMS
 *    Sign with MessageType DIGEST and ECDSA_SHA_256, DER-decode, normalise to low-s, 64-byte r‖s.
 *
 * Hedera's own KMS tutorial sends RAW bytes with ECDSA_SHA_256 (KMS then hashes with SHA-256) and
 * returns DER unchanged. That cannot verify; `tutorialRecipeSigner` reproduces it as V11's negative
 * control and must never be used for anything else.
 */

/** The two KMS calls we use, so tests can stand in a local key and production uses @aws-sdk. */
export interface KmsLike {
  sign(input: {
    KeyId: string;
    Message: Uint8Array;
    MessageType: "RAW" | "DIGEST";
    SigningAlgorithm: "ED25519_SHA_512" | "ECDSA_SHA_256";
  }): Promise<{ Signature?: Uint8Array | undefined }>;
  getPublicKey(input: { KeyId: string }): Promise<{
    PublicKey?: Uint8Array | undefined;
    KeySpec?: string | undefined;
  }>;
}

export type KmsKeyKind = "ed25519" | "ecdsa-secp256k1";

const ED25519_SPKI_PREFIX = "302a300506032b6570032100";
const SECP256K1_SPKI_PREFIX = "3056301006072a8648ce3d020106052b8104000a034200";
/** Hedera's DER form of a compressed secp256k1 key. */
const HEDERA_ECDSA_DER_PREFIX = "302d300706052b8104000a032200";
const SECP256K1_N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;

const hex = (b: Uint8Array) => Buffer.from(b).toString("hex");

export class KmsSignerError extends Error {
  override name = "KmsSignerError";
}

/**
 * KMS returns SubjectPublicKeyInfo DER. Ed25519 SPKI is already Hedera's DER form; secp256k1 comes
 * uncompressed and is compressed into Hedera's DER form.
 */
export function hederaPublicKeyFromKmsSpki(spki: Uint8Array): { kind: KmsKeyKind; publicKeyDer: string } {
  const h = hex(spki);
  if (h.startsWith(ED25519_SPKI_PREFIX) && spki.length === 44) return { kind: "ed25519", publicKeyDer: h };
  if (h.startsWith(SECP256K1_SPKI_PREFIX) && spki.length === 88 && spki[23] === 0x04) {
    const x = spki.subarray(24, 56);
    const yLast = spki[87] ?? 0;
    return {
      kind: "ecdsa-secp256k1",
      publicKeyDer: `${HEDERA_ECDSA_DER_PREFIX}${yLast % 2 ? "03" : "02"}${hex(x)}`,
    };
  }
  throw new KmsSignerError(`unsupported KMS public key (${spki.length} bytes, ${h.slice(0, 48)}…)`);
}

/** Parses an ASN.1 DER ECDSA signature into r and s. Strict: one SEQUENCE of two positive INTEGERs. */
export function parseDerSignature(der: Uint8Array): { r: bigint; s: bigint } {
  let i = 0;
  const byte = () => {
    const b = der[i++];
    if (b === undefined) throw new KmsSignerError("truncated DER signature");
    return b;
  };
  const len = () => {
    const first = byte();
    if (first < 0x80) return first;
    if (first !== 0x81) throw new KmsSignerError("DER length form not supported");
    return byte();
  };
  const int = () => {
    if (byte() !== 0x02) throw new KmsSignerError("expected DER INTEGER");
    const n = len();
    if (n === 0 || n > 33) throw new KmsSignerError(`bad INTEGER length ${n}`);
    const bytes = der.subarray(i, i + n);
    if (bytes.length !== n) throw new KmsSignerError("truncated DER INTEGER");
    i += n;
    if ((bytes[0] ?? 0) & 0x80) throw new KmsSignerError("negative DER INTEGER");
    return BigInt(`0x${hex(bytes)}`);
  };
  if (byte() !== 0x30) throw new KmsSignerError("expected DER SEQUENCE");
  if (len() !== der.length - i) throw new KmsSignerError("DER SEQUENCE length mismatch");
  const r = int();
  const s = int();
  if (i !== der.length) throw new KmsSignerError("trailing bytes after DER signature");
  return { r, s };
}

/** DER → 64-byte r‖s with s in the lower half of the curve order (Hedera rejects high-s). */
export function derToCompactLowS(der: Uint8Array): Uint8Array {
  const { r, s: rawS } = parseDerSignature(der);
  if (r <= 0n || r >= SECP256K1_N || rawS <= 0n || rawS >= SECP256K1_N)
    throw new KmsSignerError("signature scalar out of range");
  const s = rawS > SECP256K1_N / 2n ? SECP256K1_N - rawS : rawS;
  const to32 = (v: bigint) => v.toString(16).padStart(64, "0");
  return Buffer.from(to32(r) + to32(s), "hex");
}

async function signature(res: Promise<{ Signature?: Uint8Array | undefined }>): Promise<Uint8Array> {
  const sig = (await res).Signature;
  if (!sig || sig.length === 0) throw new KmsSignerError("KMS returned no signature");
  return sig;
}

/** A LedgerSigner (and SDK `signWith` callback) backed by one KMS key, using the correct recipe. */
export async function kmsSigner(kms: KmsLike, keyId: string): Promise<LedgerSigner & { kind: KmsKeyKind }> {
  const { PublicKey: spki } = await kms.getPublicKey({ KeyId: keyId });
  if (!spki) throw new KmsSignerError(`KMS returned no public key for ${keyId}`);
  const { kind, publicKeyDer } = hederaPublicKeyFromKmsSpki(spki);
  if (kind === "ed25519") {
    return {
      kind,
      publicKey: publicKeyDer,
      sign: (body) =>
        signature(
          kms.sign({ KeyId: keyId, Message: body, MessageType: "RAW", SigningAlgorithm: "ED25519_SHA_512" }),
        ),
    };
  }
  return {
    kind,
    publicKey: publicKeyDer,
    sign: async (body) =>
      derToCompactLowS(
        await signature(
          kms.sign({
            KeyId: keyId,
            Message: keccak_256(body),
            MessageType: "DIGEST",
            SigningAlgorithm: "ECDSA_SHA_256",
          }),
        ),
      ),
  };
}

/** V11(c) negative control only: the tutorial's RAW + ECDSA_SHA_256 recipe, DER returned as is. */
export async function tutorialRecipeSigner(kms: KmsLike, keyId: string): Promise<LedgerSigner> {
  const { PublicKey: spki } = await kms.getPublicKey({ KeyId: keyId });
  if (!spki) throw new KmsSignerError(`KMS returned no public key for ${keyId}`);
  const { publicKeyDer } = hederaPublicKeyFromKmsSpki(spki);
  return {
    publicKey: publicKeyDer,
    sign: (body) =>
      signature(
        kms.sign({ KeyId: keyId, Message: body, MessageType: "RAW", SigningAlgorithm: "ECDSA_SHA_256" }),
      ),
  };
}
