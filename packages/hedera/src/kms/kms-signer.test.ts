import { createHash, generateKeyPairSync, sign as edSign } from "node:crypto";
import { PrivateKey, PublicKey } from "@hiero-ledger/sdk";
import { secp256k1 } from "@noble/curves/secp256k1.js";
import { describe, expect, it } from "vitest";
import { buildSignedLedgerMessage } from "../tx/ledger-message.ts";
import {
  derToCompactLowS,
  hederaPublicKeyFromKmsSpki,
  kmsSigner,
  parseDerSignature,
  tutorialRecipeSigner,
  type KmsLike,
} from "./kms-signer.ts";

/**
 * A stand-in for AWS KMS with AWS's documented semantics, backed by local keys (tests only):
 * GetPublicKey returns SubjectPublicKeyInfo DER; ED25519_SHA_512 + RAW is pure Ed25519;
 * ECDSA_SHA_256 + RAW hashes the message with SHA-256 first; + DIGEST signs the 32 bytes given;
 * ECDSA signatures come back DER-encoded and, like OpenSSL, are not normalised to low-s.
 */
function fakeKms(): KmsLike & { calls: { MessageType: string; SigningAlgorithm: string }[] } {
  const ed = generateKeyPairSync("ed25519");
  const k1 = secp256k1.utils.randomSecretKey();
  const k1Spki = Buffer.concat([
    Buffer.from("3056301006072a8648ce3d020106052b8104000a034200", "hex"),
    secp256k1.getPublicKey(k1, false),
  ]);
  const calls: { MessageType: string; SigningAlgorithm: string }[] = [];
  return {
    calls,
    async getPublicKey({ KeyId }) {
      if (KeyId === "ed") return { PublicKey: ed.publicKey.export({ type: "spki", format: "der" }) };
      return { PublicKey: k1Spki, KeySpec: "ECC_SECG_P256K1" };
    },
    async sign({ KeyId, Message, MessageType, SigningAlgorithm }) {
      calls.push({ MessageType, SigningAlgorithm });
      if (KeyId === "ed") {
        if (SigningAlgorithm !== "ED25519_SHA_512" || MessageType !== "RAW")
          throw new Error("bad ed request");
        return { Signature: edSign(null, Message, ed.privateKey) };
      }
      if (SigningAlgorithm !== "ECDSA_SHA_256") throw new Error("bad k1 request");
      if (MessageType === "DIGEST" && Message.length !== 32)
        throw new Error("ValidationException: digest length");
      const digest = MessageType === "RAW" ? createHash("sha256").update(Message).digest() : Message;
      return { Signature: secp256k1.sign(digest, k1, { prehash: false, lowS: false, format: "der" }) };
    },
  };
}

const spec = {
  topicId: "0.0.9000001",
  payer: "0.0.9000002",
  submitNodeAccountId: "0.0.3",
  validStart: new Date("2026-12-05T21:00:00Z"),
  message: '{"p":"restaker","v":1,"id":"snapshot:20792"}',
};

describe("kmsSigner (V11 recipes against a KMS stand-in)", () => {
  it("(a) Ed25519: RAW + ED25519_SHA_512 verifies with Hedera's PublicKey", async () => {
    const kms = fakeKms();
    const s = await kmsSigner(kms, "ed");
    expect(s.kind).toBe("ed25519");
    const body = Buffer.from("restaker V11 fixed bytes");
    expect(PublicKey.fromString(s.publicKey).verify(body, await s.sign(body))).toBe(true);
    await expect(buildSignedLedgerMessage(spec, s)).resolves.toBeDefined();
    expect(kms.calls.every((c) => c.MessageType === "RAW" && c.SigningAlgorithm === "ED25519_SHA_512")).toBe(
      true,
    );
  });

  it("(b) ECDSA: keccak256 → DIGEST → DER → low-s → r‖s verifies, on many messages", async () => {
    const kms = fakeKms();
    const s = await kmsSigner(kms, "k1");
    expect(s.kind).toBe("ecdsa-secp256k1");
    const pk = PublicKey.fromString(s.publicKey);
    for (let i = 0; i < 40; i++) {
      const body = Buffer.from(`restaker V11 message ${i}`);
      const sig = await s.sign(body);
      expect(sig).toHaveLength(64);
      expect(pk.verify(body, sig), `message ${i}`).toBe(true);
    }
    await expect(buildSignedLedgerMessage(spec, s)).resolves.toBeDefined();
    expect(kms.calls.every((c) => c.MessageType === "DIGEST")).toBe(true);
  });

  it("(c) negative control: the tutorial recipe (RAW + ECDSA_SHA_256, DER unchanged) is rejected", async () => {
    const s = await tutorialRecipeSigner(fakeKms(), "k1");
    const body = Buffer.from("restaker V11 fixed bytes");
    expect(PublicKey.fromString(s.publicKey).verify(body, await s.sign(body))).toBe(false);
    await expect(buildSignedLedgerMessage(spec, s)).rejects.toThrow(/does not verify/);
  });
});

describe("DER and public-key conversion", () => {
  it("maps KMS SPKI keys to the same keys the SDK derives", () => {
    const ed = PrivateKey.generateED25519();
    const edSpki = Buffer.from(ed.publicKey.toStringDer(), "hex");
    expect(hederaPublicKeyFromKmsSpki(edSpki).publicKeyDer).toBe(ed.publicKey.toStringDer());

    const k1 = PrivateKey.generateECDSA();
    const uncompressed = secp256k1.Point.fromBytes(k1.publicKey.toBytesRaw()).toBytes(false);
    const spki = Buffer.concat([
      Buffer.from("3056301006072a8648ce3d020106052b8104000a034200", "hex"),
      uncompressed,
    ]);
    expect(hederaPublicKeyFromKmsSpki(spki)).toEqual({
      kind: "ecdsa-secp256k1",
      publicKeyDer: k1.publicKey.toStringDer(),
    });
    expect(() => hederaPublicKeyFromKmsSpki(new Uint8Array(32))).toThrow(/unsupported/);
  });

  it("normalises a high-s signature and keeps a low-s one", () => {
    const sk = secp256k1.utils.randomSecretKey();
    const digest = new Uint8Array(32).fill(7);
    const low = secp256k1.Signature.fromBytes(secp256k1.sign(digest, sk, { prehash: false }));
    const high = new secp256k1.Signature(low.r, secp256k1.Point.CURVE().n - low.s);
    const hexOf = (b: Uint8Array) => Buffer.from(b).toString("hex");
    expect(hexOf(derToCompactLowS(high.toBytes("der")))).toBe(hexOf(low.toBytes("compact")));
    expect(hexOf(derToCompactLowS(low.toBytes("der")))).toBe(hexOf(low.toBytes("compact")));
  });

  it("refuses malformed DER", () => {
    expect(() => parseDerSignature(Uint8Array.from([0x30, 0x02, 0x02, 0x00]))).toThrow();
    expect(() => parseDerSignature(Uint8Array.from([0x31, 0x00]))).toThrow(/SEQUENCE/);
    expect(() => derToCompactLowS(Uint8Array.from([0x30, 0x06, 0x02, 0x01, 0x00, 0x02, 0x01, 0x01]))).toThrow(
      /out of range/,
    );
  });
});
