import { PublicKey } from "@hiero-ledger/sdk";

export type MessageKeyType = "ED25519" | "ECDSA_SECP256K1";

/**
 * Verifies a wallet's `hedera_signMessage` signature over the exact bytes the wallet signed (the caller
 * builds them, e.g. "\x19Hedera Signed Message:\n" + length + text). Uses SDK 2.90.1's own verification:
 * Ed25519 over the bytes, ECDSA secp256k1 over keccak256(bytes) with a 64-byte r‖s signature, which is how
 * the SDK's PrivateKey.sign (and so the wallets built on it) signs.
 *
 * `publicKey` is hex, raw (32 bytes Ed25519, 33 bytes compressed secp256k1) or DER, as the mirror's
 * `key.key` gives it. Any malformed key or signature returns false: an auth check must fail closed.
 */
export function verifyMessageSignature(
  publicKey: string,
  keyType: MessageKeyType,
  message: Uint8Array,
  signature: Uint8Array,
): boolean {
  if (signature.length !== 64) return false;
  let key: PublicKey;
  try {
    key =
      keyType === "ED25519" ? PublicKey.fromStringED25519(publicKey) : PublicKey.fromStringECDSA(publicKey);
  } catch {
    return false;
  }
  try {
    return key.verify(message, signature);
  } catch {
    return false;
  }
}
