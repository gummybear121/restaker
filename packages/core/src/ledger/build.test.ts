import { describe, expect, it } from "vitest";
import { loadSnapshotFixture } from "../../test/fixtures.ts";
import { buildSnapshot } from "../snapshot.ts";
import { WF_V1_PARAMS } from "../move-economics.ts";
import {
  algoLedgerMessage,
  capitalLedgerMessage,
  costLedgerMessage,
  snapshotLedgerMessage,
} from "./build.ts";
import { decodeLedgerMessage, encodeLedgerMessage } from "./messages.ts";

const fx = loadSnapshotFixture(20792);
const snap = buildSnapshot(fx.stake, fx.nodePages);
const DIGEST = "13fbcd6967037a2788443b470091a555396b7950ec769b40fe98e0711a7f6b06";

describe("snapshotLedgerMessage on the real period 20792", () => {
  it("anchors the archive digest with R, T, b and the node count", () => {
    const m = snapshotLedgerMessage(snap, DIGEST, "public-mainnet", new Date("2026-12-05T14:15:11.010Z"));
    expect(m).toEqual({
      p: "restaker",
      v: 1,
      t: "snapshot",
      id: "snapshot:20792",
      pd: 20792,
      ts: "2026-12-05T14:15:11.010Z",
      R: "4967",
      T: "896254042100000000",
      b: "1",
      nodes: 31,
      sha: DIGEST,
      src: "public-mainnet",
    });
    const line = encodeLedgerMessage(m);
    expect(Buffer.byteLength(line)).toBeLessThan(1024);
    expect(decodeLedgerMessage(line)).toEqual(m);
  });
});

const AT = new Date("2026-12-05T14:15:10.829Z");
const HASH = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

describe("algoLedgerMessage", () => {
  it("publishes the wf-v1 parameters and fee terms that the code actually uses", () => {
    const m = algoLedgerMessage(HASH, 20792, AT);
    expect(m.id).toBe("algo:wf-v1.0.0:4b825dc642cb6eb9");
    expect(m.params).toEqual({
      bufferBps: Number(WF_V1_PARAMS.bufferBps),
      hysteresisBps: Number(WF_V1_PARAMS.hysteresisBps),
      H: Number(WF_V1_PARAMS.horizonDays),
      minGainMultiple: Number(WF_V1_PARAMS.minGainMultiple),
      forfeitDays: Number(WF_V1_PARAMS.forfeitDays),
      feeBps: 1500,
      feeHorizonDays: 365,
    });
    expect(decodeLedgerMessage(encodeLedgerMessage(m))).toEqual(m);
  });

  it("changes id with the code hash, so each build is its own message", () => {
    expect(algoLedgerMessage("a".repeat(40), 20792, AT).id).not.toBe(algoLedgerMessage(HASH, 20792, AT).id);
  });

  it("rejects a code hash that is not hex", () => {
    expect(() => algoLedgerMessage("main", 20792, AT)).toThrow(RangeError);
  });
});

describe("capitalLedgerMessage and costLedgerMessage", () => {
  const TX = "0.0.10223690-1796428799-010295687";

  it("keys builder funding by its transaction and keeps the amount exact above 2^53", () => {
    const m = capitalLedgerMessage(12_345_678_901_234_567_890n, "0.0.10223690", TX, "agent float", 20792, AT);
    expect(m.id).toBe(`capital:${TX}`);
    expect(m.amt).toBe("12345678901234567890");
    expect(decodeLedgerMessage(encodeLedgerMessage(m))).toEqual(m);
    expect(() => capitalLedgerMessage(0n, "0.0.1", TX, "", 20792, AT)).toThrow(RangeError);
  });

  it("batches HCS fees per day and keys other costs by transaction or invoice", () => {
    expect(costLedgerMessage("hcs", 80_000n, "tinybar", 20792, AT).id).toBe("cost:hcs:20792");
    const fee = costLedgerMessage("hedera_fee", 5_000_000n, "tinybar", 20792, AT, { tx: TX });
    expect(fee.id).toBe(`cost:hedera_fee:${TX}`);
    const inv = costLedgerMessage("mirror_api", 49_000_000n, "usd_micros", 20792, AT, {
      inv: "f".repeat(64),
    });
    expect(inv.id).toBe(`cost:mirror_api:${"f".repeat(32)}`);
    for (const m of [fee, inv]) expect(decodeLedgerMessage(encodeLedgerMessage(m))).toEqual(m);
    expect(() => costLedgerMessage("infra_offchain", 1n, "usd_micros", 20792, AT)).toThrow(RangeError);
  });
});
