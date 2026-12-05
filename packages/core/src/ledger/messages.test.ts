import { describe, expect, it } from "vitest";
import {
  decodeLedgerMessage,
  encodeLedgerMessage,
  LedgerMessageTooLargeError,
  type LedgerMessage,
} from "./messages.ts";

const base = { p: "restaker", v: 1, pd: 20792, ts: "2026-12-05T00:00:21.000Z" } as const;
const SHA = "13fbcd6967037a2788443b470091a555396b7950ec769b40fe98e0711a7f6b06";

describe("ledger messages v1", () => {
  it("encodes the real period-20792 snapshot message as one line under 1,024 bytes", () => {
    const msg: LedgerMessage = {
      ...base,
      t: "snapshot",
      id: "snapshot:20792",
      R: "4967",
      T: "896254042100000000",
      b: "1",
      nodes: 31,
      sha: SHA,
      src: "public-mainnet",
    };
    const line = encodeLedgerMessage(msg);
    expect(line).not.toContain("\n");
    expect(Buffer.byteLength(line)).toBeLessThan(1024);
    expect(decodeLedgerMessage(line)).toEqual(msg);
  });

  it("encodes a fee assessment with its snapshot basis", () => {
    const line = encodeLedgerMessage({
      ...base,
      t: "fee_assessed",
      id: "fee:0.0.10223690:2027-01",
      c: "0.0.10223690",
      pdFrom: 20793,
      pdTo: 20822,
      extra: "160158306000",
      forfeitNet: "0",
      rate: "0.15",
      fee: "24023745900",
      basis: [SHA],
    });
    expect(decodeLedgerMessage(line).t).toBe("fee_assessed");
  });

  it("rejects amounts that are not integer tinybar strings", () => {
    expect(() =>
      encodeLedgerMessage({
        ...base,
        t: "pnl_daily",
        id: "pnl:20792",
        rev: "1.5",
        cost: "0",
        net: "0",
        cumRev: "0",
        cumCost: "0",
      }),
    ).toThrow();
  });

  it("rejects unknown message types and protocol tags", () => {
    expect(() => decodeLedgerMessage(JSON.stringify({ ...base, t: "mint", id: "x" }))).toThrow();
    expect(() =>
      decodeLedgerMessage(JSON.stringify({ ...base, p: "other", t: "capital", id: "x" })),
    ).toThrow();
  });

  it("refuses a message that would be chunked", () => {
    expect(() =>
      encodeLedgerMessage({
        ...base,
        t: "algo",
        id: "algo:wf-v1.0.0",
        algo: "wf-v1.0.0",
        params: { blob: "x".repeat(1100) },
        codeHash: SHA,
      }),
    ).toThrow(LedgerMessageTooLargeError);
  });
});
