/** Test helpers for the auth tests. Not imported by production code. */
import { createPrivateKey, generateKeyPairSync, sign } from "node:crypto";
import type { KeyObject } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { parseMirrorJson } from "@restaker/core";
import { MAINNET_PD_20792_DIR } from "../../test/fixture-paths.ts";
import { encodeSignatureMap, prefixMessageToSign } from "./challenge.ts";

/** Real archived mainnet account records (period 20792). */
export const ED25519_ACCOUNT = "0.0.10223690";
export const ECDSA_ACCOUNT = "0.0.10928850";
export const KEYLESS_ACCOUNT = "0.0.800";

export function archivedAccount(id: string): Record<string, unknown> {
  const text = readFileSync(join(MAINNET_PD_20792_DIR, `account-${id}.json`), "utf8");
  return parseMirrorJson(text) as Record<string, unknown>;
}

export interface TestKey {
  privateKey: KeyObject;
  /** Raw 32-byte Ed25519 public key. */
  raw: Uint8Array;
  hex: string;
}

/** A fresh Ed25519 key pair for our own tests (not a real holder's key). */
export function newEd25519(): TestKey {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const jwk = publicKey.export({ format: "jwk" });
  if (typeof jwk.x !== "string") throw new Error("no x in Ed25519 JWK");
  const raw = new Uint8Array(Buffer.from(jwk.x, "base64url"));
  return { privateKey, raw, hex: Buffer.from(raw).toString("hex") };
}

/**
 * The archived record of `id`, with only its `key` field replaced by `key`: we cannot sign with the
 * real holder's private key, so the test signs with a generated key and puts that key on the record.
 */
export function archivedAccountWithKey(id: string, key: unknown): Record<string, unknown> {
  return { ...archivedAccount(id), key };
}

/** What a wallet returns from hedera_signMessage: base64 SignatureMap over the prefixed message. */
export function walletSign(key: TestKey, message: string): string {
  const signature = sign(null, Buffer.from(prefixMessageToSign(message), "utf8"), key.privateKey);
  return encodeSignatureMap([
    { pubKeyPrefix: key.raw, kind: "ed25519", signature: new Uint8Array(signature) },
  ]);
}

/**
 * A protobuf `Key { keyList { keys: [Key{ed25519}, Key{ed25519}] } }`, hex: the shape the mirror
 * reports as `_type: "ProtobufEncoded"`. Built here because no archived account has a key list.
 */
export function keyListHex(a: Uint8Array, b: Uint8Array): string {
  const single = (k: Uint8Array) => [0x12, k.length, ...k]; // Key.ed25519 = 2
  const list = [0x0a, 34, ...single(a), 0x0a, 34, ...single(b)]; // KeyList.keys = 1
  return Buffer.from([0x32, list.length, ...list]).toString("hex"); // Key.keyList = 6
}

// ---------------------------------------------------------------------------------------------
// ECDSA secp256k1, signed by SDK 2.90.1 itself
// ---------------------------------------------------------------------------------------------

/** The part of @hiero-ledger/sdk 2.90.1 these tests use. */
interface SdkEcdsaPrivateKey {
  sign(bytes: Uint8Array): Uint8Array;
  toBytesRaw(): Uint8Array;
  publicKey: { toBytesRaw(): Uint8Array };
}
interface SdkSubset {
  PrivateKey: { generateECDSA(): SdkEcdsaPrivateKey };
}

/**
 * apps/api does not depend on @hiero-ledger/sdk itself (pnpm keeps it private to @restaker/hedera), so
 * the tests load the very copy @restaker/hedera resolves: SDK 2.90.1, the one verifyMessageSignature uses.
 */
const HEDERA_PACKAGE_JSON = join(
  import.meta.dirname,
  "..",
  "..",
  "..",
  "..",
  "packages",
  "hedera",
  "package.json",
);
const loadFromHedera = createRequire(HEDERA_PACKAGE_JSON);
const sdk = loadFromHedera("@hiero-ledger/sdk") as SdkSubset;

export interface EcdsaTestKey {
  /** The SDK key: signs keccak256(bytes), 64-byte low-S r||s, as a wallet built on the SDK does. */
  sdkKey: SdkEcdsaPrivateKey;
  /** Raw 33-byte compressed secp256k1 public key, the mirror's `key.key` and the wallet's pubKeyPrefix. */
  raw: Uint8Array;
  hex: string;
}

/** A fresh PrivateKey.generateECDSA() of SDK 2.90.1 (not a real holder's key). */
export function newEcdsa(): EcdsaTestKey {
  const sdkKey = sdk.PrivateKey.generateECDSA();
  const raw = new Uint8Array(sdkKey.publicKey.toBytesRaw());
  return { sdkKey, raw, hex: Buffer.from(raw).toString("hex") };
}

/** The UTF-8 bytes the wallet signs: hedera-wallet-connect's prefix + the challenge text. */
export function prefixedBytes(message: string): Uint8Array {
  return new Uint8Array(Buffer.from(prefixMessageToSign(message), "utf8"));
}

/** A one-pair SignatureMap carrying `signature` in the ECDSA_secp256k1 field, prefix = the raw key. */
export function ecdsaSignatureMap(key: EcdsaTestKey, signature: Uint8Array): string {
  return encodeSignatureMap([{ pubKeyPrefix: key.raw, kind: "ECDSASecp256k1", signature }]);
}

/** What an ECDSA wallet returns from hedera_signMessage: SDK sign of the prefixed bytes in a SignatureMap. */
export function walletSignEcdsa(key: EcdsaTestKey, message: string): string {
  return ecdsaSignatureMap(key, key.sdkKey.sign(prefixedBytes(message)));
}

/** secp256k1 group order n. */
const SECP256K1_N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;

const sValue = (signature: Uint8Array) =>
  BigInt("0x" + Buffer.from(signature.subarray(32, 64)).toString("hex"));

/** The same r||s with s replaced by n - s: still a valid ECDSA signature, of the other S parity. */
export function flipS(signature: Uint8Array): Uint8Array {
  const s = (SECP256K1_N - sValue(signature)).toString(16).padStart(64, "0");
  return new Uint8Array([...signature.subarray(0, 32), ...Buffer.from(s, "hex")]);
}

export function isLowS(signature: Uint8Array): boolean {
  return sValue(signature) <= SECP256K1_N / 2n;
}

/**
 * The same private key as a node:crypto KeyObject: a SEC1 ECPrivateKey DER holding only d and the
 * secp256k1 OID, so OpenSSL derives the public point itself.
 */
export function ecdsaNodeKey(key: EcdsaTestKey): KeyObject {
  const der = Buffer.concat([
    Buffer.from("302e0201010420", "hex"),
    Buffer.from(key.sdkKey.toBytesRaw()),
    Buffer.from("a00706052b8104000a", "hex"),
  ]);
  return createPrivateKey({ key: der, format: "der", type: "sec1" });
}

/**
 * The same key signing the prefixed bytes the usual (non-Hedera) way: ECDSA over SHA-256 instead of
 * keccak256, 64-byte r||s, normalised to low S so the hash is the only difference.
 */
export function sha256SignEcdsa(key: EcdsaTestKey, message: string): Uint8Array {
  const sig = new Uint8Array(
    sign("sha256", prefixedBytes(message), { key: ecdsaNodeKey(key), dsaEncoding: "ieee-p1363" }),
  );
  return isLowS(sig) ? sig : flipS(sig);
}
