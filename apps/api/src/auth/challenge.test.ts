import { createPublicKey, verify as cryptoVerify } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { VerifyChallengeDeps } from "./challenge.ts";
import {
  CHALLENGE_TTL_MS,
  decodeSignatureMap,
  encodeSignatureMap,
  issueChallenge,
  MemoryChallengeStore,
  prefixMessageToSign,
  SignatureFormatError,
  verifyAccountSignature,
  verifyChallengeResponse,
} from "./challenge.ts";
import {
  archivedAccount,
  archivedAccountWithKey,
  ECDSA_ACCOUNT,
  ecdsaNodeKey,
  ecdsaSignatureMap,
  ED25519_ACCOUNT,
  flipS,
  isLowS,
  KEYLESS_ACCOUNT,
  keyListHex,
  newEcdsa,
  newEd25519,
  prefixedBytes,
  sha256SignEcdsa,
  walletSign,
  walletSignEcdsa,
} from "./test-support.ts";

const T0 = new Date("2026-12-06T12:00:00.000Z");

function setup(record: unknown, accountId = ED25519_ACCOUNT) {
  let clock = T0;
  const store = new MemoryChallengeStore({ now: () => clock });
  const loads: string[] = [];
  const deps: VerifyChallengeDeps = {
    store,
    now: () => clock,
    loadAccount: async (id) => {
      loads.push(id);
      return record;
    },
  };
  const challenge = issueChallenge({ accountId, domain: "restaker.app", network: "mainnet", now: T0 });
  return {
    deps,
    store,
    loads,
    challenge,
    put: () => store.put(challenge),
    setClock: (d: Date) => {
      clock = d;
    },
  };
}

describe("prefixMessageToSign", () => {
  it("matches hedera-wallet-connect 2.1.3 lib/shared/utils.js byte for byte", () => {
    expect(prefixMessageToSign("hello")).toBe("\x19Hedera Signed Message:\n5hello");
    expect(Buffer.from(prefixMessageToSign("ab"), "utf8").toString("hex")).toBe(
      "19" + Buffer.from("Hedera Signed Message:\n2ab").toString("hex"),
    );
  });
});

describe("issueChallenge", () => {
  it("binds account, domain, network, nonce and a 5-minute expiry into the text", () => {
    const c = issueChallenge({
      accountId: ED25519_ACCOUNT,
      domain: "restaker.app",
      network: "mainnet",
      now: T0,
    });
    expect(c.expiresAt.getTime() - c.issuedAt.getTime()).toBe(CHALLENGE_TTL_MS);
    expect(c.issuedAt.toISOString()).toBe(T0.toISOString());
    expect(c.nonce).toMatch(/^[0-9a-f]{32}$/);
    expect(c.message).toBe(
      [
        "restaker.app wants you to sign in to Restaker with your Hedera account:",
        "0.0.10223690",
        "",
        "Signing proves you control this account. It is not a transaction and costs nothing.",
        "",
        "Network: hedera:mainnet",
        `Nonce: ${c.nonce}`,
        "Issued At: 2026-12-06T12:00:00.000Z",
        "Expiration Time: 2026-12-06T12:05:00.000Z",
      ].join("\n"),
    );
    // ASCII only, so the JS-length prefix equals the UTF-8 byte length.
    expect(Buffer.byteLength(c.message, "utf8")).toBe(c.message.length);
  });

  it("uses a fresh id and nonce each time", () => {
    const a = issueChallenge({
      accountId: ED25519_ACCOUNT,
      domain: "restaker.app",
      network: "mainnet",
      now: T0,
    });
    const b = issueChallenge({
      accountId: ED25519_ACCOUNT,
      domain: "restaker.app",
      network: "mainnet",
      now: T0,
    });
    expect(a.id).not.toBe(b.id);
    expect(a.nonce).not.toBe(b.nonce);
  });

  it("refuses malformed account IDs and domains", () => {
    const base = { domain: "restaker.app", network: "mainnet" as const, now: T0 };
    for (const accountId of ["0.0.01", "0.0", "0.0.abc", "0x6b7c76b09594b8fe3bd232325f7316dac7eefa90", ""]) {
      expect(() => issueChallenge({ ...base, accountId })).toThrow(/account ID/);
    }
    expect(() => issueChallenge({ ...base, accountId: ED25519_ACCOUNT, domain: "Evil.app\nX" })).toThrow(
      /host/,
    );
  });
});

describe("SignatureMap codec", () => {
  it("round-trips and reads hand-built protobuf bytes", () => {
    const prefix = new Uint8Array(32).fill(7);
    const sig = new Uint8Array(64).fill(9);
    const b64 = encodeSignatureMap([{ pubKeyPrefix: prefix, kind: "ed25519", signature: sig }]);
    // SignatureMap{ sigPair(1) = SignaturePair{ pubKeyPrefix(1) = 32 bytes, ed25519(3) = 64 bytes } }
    const expected = Buffer.from([0x0a, 100, 0x0a, 32, ...prefix, 0x1a, 64, ...sig]).toString("base64");
    expect(b64).toBe(expected);
    expect(decodeSignatureMap(b64)).toEqual([{ pubKeyPrefix: prefix, kind: "ed25519", signature: sig }]);
  });

  it("reads ECDSA pairs and skips unknown fields", () => {
    const pair = [0x0a, 1, 0x03, 0x32, 2, 0xaa, 0xbb, 0x78, 0x05]; // prefix, ECDSA_secp256k1(6), field 15 varint
    const b64 = Buffer.from([0x0a, pair.length, ...pair, 0x10, 0x01]).toString("base64");
    const [p] = decodeSignatureMap(b64);
    expect(p?.kind).toBe("ECDSASecp256k1");
    expect(Buffer.from(p?.signature ?? []).toString("hex")).toBe("aabb");
  });

  it("rejects non-base64, empty, truncated and group-encoded input", () => {
    for (const bad of ["", "not base64!", "AAA", Buffer.from([0x0a, 10, 0x0a]).toString("base64")]) {
      expect(() => decodeSignatureMap(bad)).toThrow(SignatureFormatError);
    }
    expect(() => decodeSignatureMap(Buffer.from([0x0b]).toString("base64"))).toThrow(/wire type/);
    // A map with a pair but no signature in it.
    expect(() => decodeSignatureMap(Buffer.from([0x0a, 3, 0x0a, 1, 0x01]).toString("base64"))).toThrow(
      /no signature/,
    );
  });
});

describe("a signatureMap made by the real wallet library", () => {
  // Produced once (2026-12-06) with hedera-wallet-connect 2.1.3's own helpers from apps/web/node_modules
  // (stringToSignerMessage, signerSignaturesToSignatureMap, signatureMapToBase64String) and a throwaway
  // PrivateKey.generateED25519() of @hiero-ledger/sdk 2.79.0; the library's verifyMessageSignature
  // accepted it. The archived record keeps every field but `key`, replaced by that throwaway key.
  const message = "restaker.app wants you to sign in:\n0.0.10223690\nNonce: abc";
  const signatureMap =
    "CmQKIEixDnXbAwz8B1gr4wbGr7/kitcTmIhmZvMzR1Eh9Y6kGkBr4Pz5XGS2sjDk09hoP7T44fATFU9BmjSP5c04ZuLtFjT2FOL6fNnqSw1x/0ya+wXe375ogo6Eqyd3jOWbthMI";
  const pub = "48b10e75db030cfc07582be306c6afbfe48ad71398886666f333475121f58ea4";
  const record = archivedAccountWithKey(ED25519_ACCOUNT, { _type: "ED25519", key: pub });

  it("decodes and verifies", () => {
    const pairs = decodeSignatureMap(signatureMap);
    expect(pairs.map((p) => [p.kind, Buffer.from(p.pubKeyPrefix).toString("hex")])).toEqual([
      ["ed25519", pub],
    ]);
    expect(verifyAccountSignature(record, ED25519_ACCOUNT, message, pairs)).toEqual({
      ok: true,
      keyType: "ED25519",
    });
  });

  it("fails for any other text", () => {
    const pairs = decodeSignatureMap(signatureMap);
    expect(verifyAccountSignature(record, ED25519_ACCOUNT, message + " ", pairs)).toMatchObject({
      ok: false,
      reason: "bad_signature",
    });
  });
});

describe("verifyChallengeResponse", () => {
  it("accepts an Ed25519 signature of the prefixed challenge text", async () => {
    const key = newEd25519();
    const s = setup(archivedAccountWithKey(ED25519_ACCOUNT, { _type: "ED25519", key: key.hex }));
    await s.put();
    const res = await verifyChallengeResponse(
      { challengeId: s.challenge.id, signature: walletSign(key, s.challenge.message) },
      s.deps,
    );
    expect(res).toMatchObject({ ok: true, accountId: ED25519_ACCOUNT, keyType: "ED25519" });
    expect(s.loads).toEqual([ED25519_ACCOUNT]);
  });

  it("refuses a signature by a key that is not the account's (wrong account)", async () => {
    const owner = newEd25519();
    const other = newEd25519();
    const s = setup(archivedAccountWithKey(ED25519_ACCOUNT, { _type: "ED25519", key: owner.hex }));
    await s.put();
    const res = await verifyChallengeResponse(
      { challengeId: s.challenge.id, signature: walletSign(other, s.challenge.message) },
      s.deps,
    );
    expect(res).toMatchObject({ ok: false, reason: "bad_signature" });
  });

  it("refuses the real archived key when the signer only claims it as pubKeyPrefix", async () => {
    // The unmodified real record: its key is a real holder's, which our generated key cannot match.
    const s = setup(archivedAccount(ED25519_ACCOUNT));
    await s.put();
    const other = newEd25519();
    const realKey = new Uint8Array(
      Buffer.from("95906e12c2b3619eae5e7450938c482d2dc51b03f0e23fc228f786563bb8a740", "hex"),
    );
    const signature = walletSign({ ...other, raw: realKey }, s.challenge.message);
    const res = await verifyChallengeResponse({ challengeId: s.challenge.id, signature }, s.deps);
    expect(res).toMatchObject({ ok: false, reason: "bad_signature" });
  });

  it("refuses an expired challenge", async () => {
    const key = newEd25519();
    const s = setup(archivedAccountWithKey(ED25519_ACCOUNT, { _type: "ED25519", key: key.hex }));
    await s.put();
    s.setClock(new Date(T0.getTime() + CHALLENGE_TTL_MS));
    const res = await verifyChallengeResponse(
      { challengeId: s.challenge.id, signature: walletSign(key, s.challenge.message) },
      s.deps,
    );
    expect(res).toMatchObject({ ok: false, reason: "challenge_expired" });
    expect(s.loads).toEqual([]);
  });

  it("accepts one millisecond before expiry", async () => {
    const key = newEd25519();
    const s = setup(archivedAccountWithKey(ED25519_ACCOUNT, { _type: "ED25519", key: key.hex }));
    await s.put();
    s.setClock(new Date(T0.getTime() + CHALLENGE_TTL_MS - 1));
    const res = await verifyChallengeResponse(
      { challengeId: s.challenge.id, signature: walletSign(key, s.challenge.message) },
      s.deps,
    );
    expect(res.ok).toBe(true);
  });

  it("refuses a replay: a challenge is single use", async () => {
    const key = newEd25519();
    const s = setup(archivedAccountWithKey(ED25519_ACCOUNT, { _type: "ED25519", key: key.hex }));
    await s.put();
    const input = { challengeId: s.challenge.id, signature: walletSign(key, s.challenge.message) };
    expect((await verifyChallengeResponse(input, s.deps)).ok).toBe(true);
    expect(await verifyChallengeResponse(input, s.deps)).toMatchObject({
      ok: false,
      reason: "unknown_challenge",
    });
  });

  it("consumes the challenge on a failed attempt too", async () => {
    const key = newEd25519();
    const s = setup(archivedAccountWithKey(ED25519_ACCOUNT, { _type: "ED25519", key: key.hex }));
    await s.put();
    await verifyChallengeResponse(
      { challengeId: s.challenge.id, signature: walletSign(key, "other") },
      s.deps,
    );
    const res = await verifyChallengeResponse(
      { challengeId: s.challenge.id, signature: walletSign(key, s.challenge.message) },
      s.deps,
    );
    expect(res).toMatchObject({ ok: false, reason: "unknown_challenge" });
  });

  it("refuses a signature over tampered text", async () => {
    const key = newEd25519();
    const s = setup(archivedAccountWithKey(ED25519_ACCOUNT, { _type: "ED25519", key: key.hex }));
    await s.put();
    const tampered = s.challenge.message.replace(
      "Expiration Time: 2026-12-06T12:05",
      "Expiration Time: 2027-12-06T12:05",
    );
    expect(tampered).not.toBe(s.challenge.message);
    const res = await verifyChallengeResponse(
      { challengeId: s.challenge.id, signature: walletSign(key, tampered) },
      s.deps,
    );
    expect(res).toMatchObject({ ok: false, reason: "bad_signature" });
  });

  it("refuses tampered text sent back with the response before checking the signature", async () => {
    const key = newEd25519();
    const s = setup(archivedAccountWithKey(ED25519_ACCOUNT, { _type: "ED25519", key: key.hex }));
    await s.put();
    const tampered = s.challenge.message + " ";
    const res = await verifyChallengeResponse(
      { challengeId: s.challenge.id, signature: walletSign(key, tampered), message: tampered },
      s.deps,
    );
    expect(res).toMatchObject({ ok: false, reason: "message_mismatch" });
  });

  it("refuses a signature without the wallet prefix", async () => {
    const key = newEd25519();
    const s = setup(archivedAccountWithKey(ED25519_ACCOUNT, { _type: "ED25519", key: key.hex }));
    await s.put();
    const { sign } = await import("node:crypto");
    const bare = sign(null, Buffer.from(s.challenge.message, "utf8"), key.privateKey);
    const signature = encodeSignatureMap([{ pubKeyPrefix: key.raw, kind: "ed25519", signature: bare }]);
    const res = await verifyChallengeResponse({ challengeId: s.challenge.id, signature }, s.deps);
    expect(res).toMatchObject({ ok: false, reason: "bad_signature" });
  });

  it("refuses a KeyList (ProtobufEncoded) account with a clear reason", async () => {
    const a = newEd25519();
    const b = newEd25519();
    const s = setup(
      archivedAccountWithKey(ED25519_ACCOUNT, { _type: "ProtobufEncoded", key: keyListHex(a.raw, b.raw) }),
    );
    await s.put();
    const res = await verifyChallengeResponse(
      { challengeId: s.challenge.id, signature: walletSign(a, s.challenge.message) },
      s.deps,
    );
    expect(res).toMatchObject({ ok: false, reason: "key_list_not_supported" });
    if (!res.ok) expect(res.message).toMatch(/key list or threshold key/);
  });

  it("refuses an unknown key type with a clear reason", async () => {
    const s = setup(archivedAccountWithKey(ED25519_ACCOUNT, { _type: "RSA_3072", key: "00ff" }));
    await s.put();
    const res = await verifyChallengeResponse(
      { challengeId: s.challenge.id, signature: walletSign(newEd25519(), s.challenge.message) },
      s.deps,
    );
    expect(res).toMatchObject({ ok: false, reason: "unsupported_key_type" });
    if (!res.ok) expect(res.message).toMatch(/RSA_3072/);
  });

  it("refuses a keyless account (real archived 0.0.800)", async () => {
    const s = setup(archivedAccount(KEYLESS_ACCOUNT), KEYLESS_ACCOUNT);
    await s.put();
    const key = newEd25519();
    const res = await verifyChallengeResponse(
      { challengeId: s.challenge.id, signature: walletSign(key, s.challenge.message) },
      s.deps,
    );
    expect(res).toMatchObject({ ok: false, reason: "account_has_no_key" });
  });

  it("refuses when the mirror answers for another account, or fails", async () => {
    const key = newEd25519();
    const s = setup(archivedAccountWithKey(ECDSA_ACCOUNT, { _type: "ED25519", key: key.hex }));
    await s.put();
    const res = await verifyChallengeResponse(
      { challengeId: s.challenge.id, signature: walletSign(key, s.challenge.message) },
      s.deps,
    );
    expect(res).toMatchObject({ ok: false, reason: "account_mismatch" });

    const t = setup(null);
    await t.put();
    const failing: VerifyChallengeDeps = {
      ...t.deps,
      loadAccount: () => Promise.reject(new Error("mirror down")),
    };
    const res2 = await verifyChallengeResponse(
      { challengeId: t.challenge.id, signature: walletSign(key, t.challenge.message) },
      failing,
    );
    expect(res2).toMatchObject({ ok: false, reason: "account_unavailable" });
  });

  it("refuses a malformed signature", async () => {
    const s = setup(archivedAccount(ED25519_ACCOUNT));
    await s.put();
    const res = await verifyChallengeResponse({ challengeId: s.challenge.id, signature: "%%%" }, s.deps);
    expect(res).toMatchObject({ ok: false, reason: "malformed_signature" });
  });
});

describe("a signatureMap made by the real wallet library: ECDSA secp256k1", () => {
  // Produced once (2026-12-06) with a throwaway PrivateKey.generateECDSA() of @hiero-ledger/sdk 2.90.1
  // signing the prefixed text, packed as a SignatureMap {sigPair {pubKeyPrefix: 33-byte compressed key,
  // ECDSA_secp256k1: 64-byte r||s}}. hedera-wallet-connect 2.1.3's verifyMessageSignature (with its SDK
  // 2.79.0 PublicKey.fromStringECDSA) accepted it and refused it for any other text; the library's own
  // signerSignaturesToSignatureMap gives the same 103-byte shape for an ECDSA key.
  const message = "restaker.app wants you to sign in:\n0.0.10928850\nNonce: abc";
  const signatureMap =
    "CmUKIQJo7vophpuWppfBzOD872T5684xbhcF1zuOZsgm8m3LrTJAsEy2JbMU2eR7YZYnp3fGkFq0D9lmvkNAv923EsoWTa94bIHtbv9Z2bIM0JeJB5Odd18lyhK98/ocZPOZ+uZWQg==";
  const pub = "0268eefa29869b96a697c1cce0fcef64f9ebce316e1705d73b8e66c826f26dcbad";
  const record = archivedAccountWithKey(ECDSA_ACCOUNT, { _type: "ECDSA_SECP256K1", key: pub });

  it("decodes and verifies", () => {
    const pairs = decodeSignatureMap(signatureMap);
    expect(
      pairs.map((p) => [p.kind, Buffer.from(p.pubKeyPrefix).toString("hex"), p.signature.length]),
    ).toEqual([["ECDSASecp256k1", pub, 64]]);
    expect(verifyAccountSignature(record, ECDSA_ACCOUNT, message, pairs)).toEqual({
      ok: true,
      keyType: "ECDSA_SECP256K1",
    });
  });

  it("fails for any other text and for the same bytes read as an Ed25519 key", () => {
    const pairs = decodeSignatureMap(signatureMap);
    expect(verifyAccountSignature(record, ECDSA_ACCOUNT, message + " ", pairs)).toMatchObject({
      ok: false,
      reason: "bad_signature",
    });
    const asEd = archivedAccountWithKey(ECDSA_ACCOUNT, { _type: "ED25519", key: pub });
    expect(verifyAccountSignature(asEd, ECDSA_ACCOUNT, message, pairs)).toMatchObject({
      ok: false,
      reason: "bad_signature",
    });
  });
});

describe("verifyChallengeResponse: ECDSA secp256k1 (SDK 2.90.1 PrivateKey.generateECDSA)", () => {
  const ecdsaRecord = (hex: string) =>
    archivedAccountWithKey(ECDSA_ACCOUNT, { _type: "ECDSA_SECP256K1", key: hex });

  async function ecdsaSetup() {
    const key = newEcdsa();
    const s = setup(ecdsaRecord(key.hex), ECDSA_ACCOUNT);
    await s.put();
    return { key, s };
  }

  it("accepts the SDK's signature of the prefixed challenge text", async () => {
    const { key, s } = await ecdsaSetup();
    expect(key.raw.length).toBe(33);
    const res = await verifyChallengeResponse(
      { challengeId: s.challenge.id, signature: walletSignEcdsa(key, s.challenge.message) },
      s.deps,
    );
    expect(res).toMatchObject({ ok: true, accountId: ECDSA_ACCOUNT, keyType: "ECDSA_SECP256K1" });
    expect(s.loads).toEqual([ECDSA_ACCOUNT]);
  });

  it("refuses a signature by another ECDSA key", async () => {
    const { s } = await ecdsaSetup();
    const res = await verifyChallengeResponse(
      { challengeId: s.challenge.id, signature: walletSignEcdsa(newEcdsa(), s.challenge.message) },
      s.deps,
    );
    expect(res).toMatchObject({ ok: false, reason: "bad_signature" });
  });

  it("refuses another key's signature even when it claims the account key as pubKeyPrefix", async () => {
    // The unmodified real archived ECDSA record: nobody here holds its private key.
    const s = setup(archivedAccount(ECDSA_ACCOUNT), ECDSA_ACCOUNT);
    await s.put();
    const realKey = new Uint8Array(
      Buffer.from("03e5f974698564163441bfad27657dd09968e03bab13b1b54e7b04d16b396ef79c", "hex"),
    );
    const other = newEcdsa();
    const signature = ecdsaSignatureMap(
      { ...other, raw: realKey },
      other.sdkKey.sign(prefixedBytes(s.challenge.message)),
    );
    const res = await verifyChallengeResponse({ challengeId: s.challenge.id, signature }, s.deps);
    expect(res).toMatchObject({ ok: false, reason: "bad_signature" });
  });

  it("refuses a signature over tampered text", async () => {
    const { key, s } = await ecdsaSetup();
    const tampered = s.challenge.message.replace("Network: hedera:mainnet", "Network: hedera:testnet");
    expect(tampered).not.toBe(s.challenge.message);
    const res = await verifyChallengeResponse(
      { challengeId: s.challenge.id, signature: walletSignEcdsa(key, tampered) },
      s.deps,
    );
    expect(res).toMatchObject({ ok: false, reason: "bad_signature" });
  });

  it("refuses an ECDSA signature over SHA-256 of the text instead of keccak256", async () => {
    const { key, s } = await ecdsaSetup();
    const sig = sha256SignEcdsa(key, s.challenge.message);
    // It is a valid secp256k1 signature by the same key, just over the wrong hash.
    const nodePublic = createPublicKey(ecdsaNodeKey(key));
    const bytes = prefixedBytes(s.challenge.message);
    expect(cryptoVerify("sha256", bytes, { key: nodePublic, dsaEncoding: "ieee-p1363" }, sig)).toBe(true);
    expect(sig.length).toBe(64);
    expect(isLowS(sig)).toBe(true);
    const res = await verifyChallengeResponse(
      { challengeId: s.challenge.id, signature: ecdsaSignatureMap(key, sig) },
      s.deps,
    );
    expect(res).toMatchObject({ ok: false, reason: "bad_signature" });
  });

  it("refuses a 65-byte (r||s||v) signature", async () => {
    const key = newEcdsa();
    for (const v of [0, 1, 27]) {
      const t = setup(ecdsaRecord(key.hex), ECDSA_ACCOUNT);
      await t.put();
      // The 64-byte prefix is a valid signature of this challenge; only the appended v byte is wrong.
      const sig = key.sdkKey.sign(prefixedBytes(t.challenge.message));
      expect(sig.length).toBe(64);
      const res = await verifyChallengeResponse(
        { challengeId: t.challenge.id, signature: ecdsaSignatureMap(key, new Uint8Array([...sig, v])) },
        t.deps,
      );
      expect(res).toMatchObject({ ok: false, reason: "bad_signature" });
    }
  });

  it("refuses the high-S twin of a valid signature", async () => {
    const { key, s } = await ecdsaSetup();
    const sig = key.sdkKey.sign(prefixedBytes(s.challenge.message));
    expect(isLowS(sig)).toBe(true);
    const res = await verifyChallengeResponse(
      { challengeId: s.challenge.id, signature: ecdsaSignatureMap(key, flipS(sig)) },
      s.deps,
    );
    expect(res).toMatchObject({ ok: false, reason: "bad_signature" });
  });

  it("refuses a valid ECDSA signature put in the ed25519 field, and an Ed25519 one for an ECDSA account", async () => {
    const { key, s } = await ecdsaSetup();
    const sig = key.sdkKey.sign(prefixedBytes(s.challenge.message));
    const res = await verifyChallengeResponse(
      {
        challengeId: s.challenge.id,
        signature: encodeSignatureMap([{ pubKeyPrefix: key.raw, kind: "ed25519", signature: sig }]),
      },
      s.deps,
    );
    expect(res).toMatchObject({ ok: false, reason: "bad_signature" });

    const t = setup(ecdsaRecord(key.hex), ECDSA_ACCOUNT);
    await t.put();
    const res2 = await verifyChallengeResponse(
      { challengeId: t.challenge.id, signature: walletSign(newEd25519(), t.challenge.message) },
      t.deps,
    );
    expect(res2).toMatchObject({ ok: false, reason: "bad_signature" });
  });

  it("refuses a replay: a challenge is single use", async () => {
    const { key, s } = await ecdsaSetup();
    const input = { challengeId: s.challenge.id, signature: walletSignEcdsa(key, s.challenge.message) };
    expect((await verifyChallengeResponse(input, s.deps)).ok).toBe(true);
    expect(await verifyChallengeResponse(input, s.deps)).toMatchObject({
      ok: false,
      reason: "unknown_challenge",
    });
  });

  it("refuses an expired challenge", async () => {
    const { key, s } = await ecdsaSetup();
    s.setClock(new Date(T0.getTime() + CHALLENGE_TTL_MS));
    const res = await verifyChallengeResponse(
      { challengeId: s.challenge.id, signature: walletSignEcdsa(key, s.challenge.message) },
      s.deps,
    );
    expect(res).toMatchObject({ ok: false, reason: "challenge_expired" });
    expect(s.loads).toEqual([]);
  });
});

describe("MemoryChallengeStore", () => {
  it("prunes expired entries first, then drops the oldest live one when full", async () => {
    let clock = T0;
    const store = new MemoryChallengeStore({ now: () => clock, maxEntries: 2 });
    const mk = (now: Date) =>
      issueChallenge({ accountId: ED25519_ACCOUNT, domain: "restaker.app", network: "mainnet", now });
    const old = mk(T0);
    const a = mk(new Date(T0.getTime() + CHALLENGE_TTL_MS));
    await store.put(old);
    await store.put(a);
    clock = new Date(T0.getTime() + CHALLENGE_TTL_MS);
    const b = mk(clock);
    await store.put(b);
    expect(store.size).toBe(2);
    expect(await store.take(old.id)).toBeUndefined();
    const c = mk(clock);
    await store.put(c);
    await store.put(mk(clock));
    expect(await store.take(b.id)).toBeUndefined();
    expect(await store.take(c.id)).toBeDefined();
  });
});
