/** Test helpers for the auth tests. Not imported by production code. */
import { generateKeyPairSync, sign } from "node:crypto";
import type { KeyObject } from "node:crypto";
import { readFileSync } from "node:fs";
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
