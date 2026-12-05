import { PrivateKey } from "@hiero-ledger/sdk";
import { describe, expect, it } from "vitest";
import {
  buildSignedLedgerMessage,
  inspectLedgerMessage,
  type LedgerSigner,
  type LedgerSubmitSpec,
} from "./ledger-message.ts";

// The real queued snapshot:20792 line (see apps/agent db-import)
const LINE =
  '{"p":"restaker","v":1,"id":"snapshot:20792","pd":20792,"ts":"2026-12-05T14:15:10.829Z","t":"snapshot","R":"4967","T":"896254042100000000","b":"1","nodes":31,"sha":"13fbcd6967037a2788443b470091a555396b7950ec769b40fe98e0711a7f6b06","src":"public-mainnet"}';

const spec: LedgerSubmitSpec = {
  topicId: "0.0.9000001",
  payer: "0.0.9000002",
  submitNodeAccountId: "0.0.3",
  validStart: new Date("2026-12-05T15:00:00.123456789Z"),
  message: LINE,
};

/** Signer over an in-memory key (tests only): the same call shape KMS will implement. */
function memorySigner(key: PrivateKey): LedgerSigner {
  return { publicKey: key.publicKey.toStringDer(), sign: async (body) => key.sign(body) };
}

describe("buildSignedLedgerMessage", () => {
  it.each([
    ["Ed25519", PrivateKey.generateED25519()],
    ["ECDSA secp256k1", PrivateKey.generateECDSA()],
  ])("signs one single-chunk topic message with an external %s signer", async (_, key) => {
    const signed = await buildSignedLedgerMessage(spec, memorySigner(key));
    expect(signed.transactionId).toBe("0.0.9000002-1796482800-123000000");
    const v = inspectLedgerMessage(signed.bytes);
    expect(v).toMatchObject({ topicId: "0.0.9000001", payer: "0.0.9000002", message: LINE });
    expect(v.nodeAccountIds).toEqual(["0.0.3"]);
    expect(v.signedBy(key.publicKey.toStringDer())).toBe(true);
    expect(v.signedBy(PrivateKey.generateED25519().publicKey.toStringDer())).toBe(false);
  });

  it("refuses a signer whose signature does not match its public key", async () => {
    const other = PrivateKey.generateED25519();
    const liar: LedgerSigner = {
      publicKey: PrivateKey.generateED25519().publicKey.toStringDer(),
      sign: async (b) => other.sign(b),
    };
    await expect(buildSignedLedgerMessage(spec, liar)).rejects.toThrow(/does not verify/);
  });

  it("refuses a message that would need a second chunk", async () => {
    const signer = memorySigner(PrivateKey.generateED25519());
    await expect(buildSignedLedgerMessage({ ...spec, message: "x".repeat(1024) }, signer)).rejects.toThrow(
      /1–1023/,
    );
    await expect(buildSignedLedgerMessage({ ...spec, payer: "agent" }, signer)).rejects.toThrow(/0\.0\.x/);
  });
});
