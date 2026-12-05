import { PrivateKey, Transaction } from "@hiero-ledger/sdk";
import { describe, expect, it } from "vitest";
import { buildSignedLedgerMessage } from "./ledger-message.ts";
import { sdkSender, signatureCount } from "./send.ts";

const spec = {
  topicId: "0.0.9000001",
  payer: "0.0.9000002",
  submitNodeAccountId: "0.0.3",
  validStart: new Date("2026-12-05T21:00:00Z"),
  message: '{"p":"restaker","v":1,"id":"snapshot:20792"}',
};

async function signedBytes(): Promise<Uint8Array> {
  const key = PrivateKey.generateED25519();
  const signed = await buildSignedLedgerMessage(spec, {
    publicKey: key.publicKey.toStringDer(),
    sign: async (b) => key.sign(b),
  });
  return signed.bytes;
}

describe("sdkSender", () => {
  it("counts the signature on signed ledger bytes", async () => {
    expect(signatureCount(Transaction.fromBytes(await signedBytes()))).toBe(1);
  });

  it("refuses unsigned bytes before contacting any node", async () => {
    const tx = Transaction.fromBytes(await signedBytes());
    tx.removeAllSignatures();
    expect(signatureCount(tx)).toBe(0);
    const sender = sdkSender("testnet");
    try {
      await expect(sender.send(tx.toBytes())).rejects.toThrow(/unsigned/);
    } finally {
      sender.close();
    }
  });
});
