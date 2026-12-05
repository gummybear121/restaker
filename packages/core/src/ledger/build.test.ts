import { describe, expect, it } from "vitest";
import { loadSnapshotFixture } from "../../test/fixtures.ts";
import { buildSnapshot } from "../snapshot.ts";
import { snapshotLedgerMessage } from "./build.ts";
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
