import { PrivateKey, PublicKey } from "@hiero-ledger/sdk";
import type { KmsLike } from "@restaker/hedera";
import { describe, expect, it } from "vitest";
import { ConfigError, loadConfig } from "./config.ts";
import {
  healthSigners,
  LocalKeyError,
  ledgerSigner,
  operatorSigner,
  parseLocalKey,
  signerSource,
} from "./signers.ts";

const BODY = new TextEncoder().encode("restaker ledger body bytes");
const ED25519_SPKI_PREFIX = "302a300506032b6570032100";

/** A KmsLike over a local Ed25519 key, counting calls (as kms-signer's tests stand in for AWS). */
function fakeKms(key = PrivateKey.generateED25519()) {
  const calls = { getPublicKey: 0, sign: 0, regions: [] as string[] };
  const kms: KmsLike = {
    getPublicKey: async () => {
      calls.getPublicKey++;
      return { PublicKey: Buffer.from(ED25519_SPKI_PREFIX + key.publicKey.toStringRaw(), "hex") };
    },
    sign: async ({ Message }) => {
      calls.sign++;
      return { Signature: key.sign(Message) };
    },
  };
  return {
    key,
    calls,
    client: (region: string) => {
      calls.regions.push(region);
      return kms;
    },
  };
}

const testnet = (extra: Record<string, string>) =>
  loadConfig({ LEDGER_NETWORK: "testnet", ...extra }, "/repo");

describe("parseLocalKey", () => {
  for (const [type, gen] of [
    ["Ed25519", () => PrivateKey.generateED25519()],
    ["ECDSA secp256k1", () => PrivateKey.generateECDSA()],
  ] as const) {
    it(`${type}: a DER key signs body bytes that verify with its public key`, async () => {
      const key = gen();
      const signer = parseLocalKey("AGENT_OPERATOR_PRIVATE_KEY", key.toStringDer());
      expect(signer.publicKey).toBe(key.publicKey.toStringDer());
      expect(signer.kind).toBe(type === "Ed25519" ? "ed25519" : "ecdsa-secp256k1");
      const sig = await signer.sign(BODY);
      expect(sig).toHaveLength(64);
      const pub = PublicKey.fromString(signer.publicKey);
      expect(pub.verify(BODY, sig)).toBe(true);
      expect(pub.verify(new TextEncoder().encode("other bytes"), sig)).toBe(false);
      expect(gen().publicKey.verify(BODY, sig)).toBe(false);
    });
  }

  it("takes 0x-hex as ECDSA and refuses bare raw hex as ambiguous", async () => {
    const key = PrivateKey.generateECDSA();
    const signer = parseLocalKey("AGENT_LEDGER_PRIVATE_KEY", `0x${key.toStringRaw()}`);
    expect(signer.kind).toBe("ecdsa-secp256k1");
    expect(PublicKey.fromString(signer.publicKey).verify(BODY, await signer.sign(BODY))).toBe(true);
    expect(() => parseLocalKey("AGENT_LEDGER_PRIVATE_KEY", key.toStringRaw())).toThrow(LocalKeyError);
  });

  it("never puts the key in an error message or in the signer's JSON", () => {
    const key = PrivateKey.generateED25519();
    const raw = key.toStringRaw();
    const der = key.toStringDer();
    for (const bad of [
      raw,
      `${der}zz`,
      `${der.slice(0, -2)}`,
      `30${raw}`,
      `0x${raw}00`,
      `not-a-key-${raw}`,
    ]) {
      let message = "";
      try {
        parseLocalKey("AGENT_OPERATOR_PRIVATE_KEY", bad);
      } catch (e) {
        message = String(e instanceof Error ? (e.stack ?? e.message) : e);
      }
      expect(message).toContain("AGENT_OPERATOR_PRIVATE_KEY");
      expect(message).not.toContain(raw);
      expect(message).not.toContain(bad);
    }
    const json = JSON.stringify(parseLocalKey("AGENT_OPERATOR_PRIVATE_KEY", der));
    expect(json).not.toContain(raw);
    expect(json).toContain(key.publicKey.toStringDer());
  });
});

describe("operatorSigner / ledgerSigner", () => {
  it("picks KMS over an env key when both are set", async () => {
    const env = PrivateKey.generateED25519();
    const kms = fakeKms();
    const config = testnet({
      KMS_OPERATOR_KEY_ID: "alias/op",
      AGENT_OPERATOR_PRIVATE_KEY: env.toStringDer(),
      AWS_REGION: "eu-west-1",
    });
    expect(signerSource(config, "operator")).toBe("kms");
    const signer = await operatorSigner(config, kms.client)?.();
    expect(signer?.source).toBe("kms");
    expect(signer?.publicKey).toBe(kms.key.publicKey.toStringDer());
    expect(signer?.publicKey).not.toBe(env.publicKey.toStringDer());
    await signer?.sign(BODY);
    expect(kms.calls).toEqual({ getPublicKey: 1, sign: 1, regions: ["eu-west-1"] });
  });

  it("uses the env key without touching KMS when no KMS key ID is set", async () => {
    const op = PrivateKey.generateECDSA();
    const led = PrivateKey.generateED25519();
    const kms = fakeKms();
    const config = testnet({
      AGENT_OPERATOR_PRIVATE_KEY: op.toStringDer(),
      AGENT_LEDGER_PRIVATE_KEY: led.toStringDer(),
    });
    const o = await operatorSigner(config, kms.client)?.();
    const l = await ledgerSigner(config, kms.client)?.();
    expect(o).toMatchObject({
      source: "env",
      kind: "ecdsa-secp256k1",
      publicKey: op.publicKey.toStringDer(),
    });
    expect(l).toMatchObject({ source: "env", kind: "ed25519", publicKey: led.publicKey.toStringDer() });
    const sig = (await o?.sign(BODY)) ?? new Uint8Array();
    expect(op.publicKey.verify(BODY, sig)).toBe(true);
    expect(kms.calls.regions).toEqual([]);
  });

  it("is undefined per role when neither is set, and mixes per role", () => {
    const config = testnet({
      KMS_LEDGER_KEY_ID: "alias/ledger",
      AGENT_OPERATOR_PRIVATE_KEY: PrivateKey.generateED25519().toStringDer(),
    });
    expect(signerSource(config, "operator")).toBe("env");
    expect(signerSource(config, "ledger")).toBe("kms");
    expect(operatorSigner(loadConfig({}, "/repo"))).toBeUndefined();
    expect(ledgerSigner(loadConfig({}, "/repo"))).toBeUndefined();
    expect(healthSigners(config)).toEqual({
      kmsKeyIds: ["alias/ledger"],
      localSigners: ["operator: AGENT_OPERATOR_PRIVATE_KEY (ed25519, testnet only)"],
    });
  });

  it("keeps mainnet on KMS: an env key is refused before any signer exists", () => {
    const der = PrivateKey.generateED25519().toStringDer();
    expect(() =>
      loadConfig({ KMS_OPERATOR_KEY_ID: "alias/op", AGENT_LEDGER_PRIVATE_KEY: der }, "/repo"),
    ).toThrow(ConfigError);
  });
});
