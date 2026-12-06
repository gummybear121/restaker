import { PrivateKey } from "@hiero-ledger/sdk";
import { keccak_256 } from "@noble/hashes/sha3.js";
import { secp256k1 } from "@noble/curves/secp256k1.js";
import { describe, expect, it } from "vitest";
import { verifyMessageSignature } from "./message-signature.ts";

const prefixed = (text: string) => {
  const body = new TextEncoder().encode(text);
  return new Uint8Array([...new TextEncoder().encode(`\x19Hedera Signed Message:\n${body.length}`), ...body]);
};
const MSG = prefixed("restaker sign-in 0.0.12345 nonce 9f1c2e");

describe("verifyMessageSignature", () => {
  for (const [type, gen] of [
    ["ED25519", () => PrivateKey.generateED25519()],
    ["ECDSA_SECP256K1", () => PrivateKey.generateECDSA()],
  ] as const) {
    it(`${type}: accepts the key's signature, rejects another message, key or a flipped bit`, () => {
      const k = gen();
      const sig = k.sign(MSG);
      const raw = k.publicKey.toStringRaw();
      expect(verifyMessageSignature(raw, type, MSG, sig)).toBe(true);
      expect(verifyMessageSignature(k.publicKey.toStringDer(), type, MSG, sig)).toBe(true);
      expect(
        verifyMessageSignature(raw, type, prefixed("restaker sign-in 0.0.12346 nonce 9f1c2e"), sig),
      ).toBe(false);
      expect(verifyMessageSignature(gen().publicKey.toStringRaw(), type, MSG, sig)).toBe(false);
      const flipped = Uint8Array.from(sig);
      flipped[10] = (flipped[10] ?? 0) ^ 1;
      expect(verifyMessageSignature(raw, type, MSG, flipped)).toBe(false);
    });
  }

  it("ECDSA is checked over keccak256 of the bytes, as an independent secp256k1 signer makes it", () => {
    const priv = secp256k1.utils.randomSecretKey();
    const pub = Buffer.from(secp256k1.getPublicKey(priv, true)).toString("hex");
    const sig = secp256k1.sign(keccak_256(MSG), priv, { prehash: false, lowS: true });
    expect(verifyMessageSignature(pub, "ECDSA_SECP256K1", MSG, sig)).toBe(true);
    // The same signature over SHA-256 of the message is not what the SDK checks
    const sha = secp256k1.sign(MSG, priv, { lowS: true }); // prehash: sha256
    expect(verifyMessageSignature(pub, "ECDSA_SECP256K1", MSG, sha)).toBe(false);
  });

  it("fails closed on a malformed key, the wrong key type or a wrong-length signature", () => {
    const ed = PrivateKey.generateED25519();
    const sig = ed.sign(MSG);
    expect(verifyMessageSignature("zz", "ED25519", MSG, sig)).toBe(false);
    expect(verifyMessageSignature(ed.publicKey.toStringRaw(), "ECDSA_SECP256K1", MSG, sig)).toBe(false);
    expect(verifyMessageSignature(ed.publicKey.toStringRaw(), "ED25519", MSG, sig.slice(0, 63))).toBe(false);
    expect(verifyMessageSignature(ed.publicKey.toStringRaw(), "ED25519", MSG, new Uint8Array(65))).toBe(
      false,
    );
  });
});
