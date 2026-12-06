import { describe, expect, it } from "vitest";
import type { NodeHealthRow, Wire } from "@restaker/core";
import type { SegmentsResponse } from "./api.ts";
import { crawlReading, fillLine, networkSummary } from "./bento.ts";

type Row = Wire<NodeHealthRow>;
const row = (nodeId: number, fillBps: string, room: string, flags: Row["flags"] = []): Row => ({
  nodeId,
  accountId: `0.0.${nodeId + 3}`,
  description: null,
  stakeRewarded: "0",
  maxStake: "0",
  rate: "4971",
  fillBps,
  room,
  flags,
});

describe("bento readings from node-health rows", () => {
  it("counts nodes with room and picks the most room and the fullest over-cap node", () => {
    const rows = [
      row(0, "9870", "0", ["near-cap"]),
      row(5, "11256", "0", ["over-cap"]),
      row(20, "20754", "0", ["over-cap"]),
      row(43, "165", "39754502600000000"),
      row(49, "56", "40247998500000000"),
    ];
    const s = networkSummary(rows);
    expect(s).toMatchObject({ total: 5, withRoom: 2 });
    expect(s.mostRoom?.nodeId).toBe(49);
    expect(s.fullestOver?.nodeId).toBe(20);
  });

  it("breaks ties on the lowest node ID, and is empty-safe", () => {
    const s = networkSummary([row(9, "100", "5"), row(3, "100", "5"), row(7, "12000", "0", ["over-cap"])]);
    expect(s.mostRoom?.nodeId).toBe(3);
    expect(s.fullestOver?.nodeId).toBe(7);
    expect(networkSummary([])).toEqual({
      total: 0,
      withRoom: 0,
      mostRoom: undefined,
      fullestOver: undefined,
    });
  });

  it("draws the fill line on a 0–200% scale with the cap at the midline", () => {
    const d = fillLine(
      [row(1, "0", "1"), row(2, "10000", "0"), row(3, "40000", "0", ["over-cap"])],
      200,
      100,
    );
    expect(d.startsWith("M0.0 100.0")).toBe(true);
    expect(d).toContain(" 100.0 50.0"); // the node at its cap sits on the midline
    expect(d.endsWith(" 200.0 0.0")).toBe(true); // over 200% is clamped to the top
    expect(fillLine([row(1, "0", "1")], 200, 100)).toBe("");
  });
});

describe("the account crawl's removed-node reading", () => {
  const res = (segments: SegmentsResponse["segments"]): SegmentsResponse => ({
    scanId: "1765000000",
    period: 20793,
    scannedAt: "2026-12-06T02:13:20.000Z",
    segments,
    totals: { accounts: 0, stakeTinybar: "0" },
  });

  it("reads the published removed count and stake, and the over-cap count", () => {
    expect(
      crawlReading(
        res([
          { segment: "removed", accounts: 2962, stakeTinybar: "33891842400000000" },
          { segment: "over-cap", accounts: 5497, stakeTinybar: "232549958100000000" },
        ]),
      ),
    ).toEqual({
      removedAccounts: 2962,
      removedStakeTinybar: "33891842400000000",
      overCapAccounts: 5497,
      date: "2026-12-06",
    });
  });

  it("adds the removed and over-cap losses only when both are published", () => {
    const removed = { segment: "removed", accounts: 2962, stakeTinybar: "1" };
    const over = { segment: "over-cap", accounts: 5497, stakeTinybar: "1" };
    const loss = (rows: SegmentsResponse["segments"]) => crawlReading(res(rows))?.lossPerYearTinybar;
    expect(
      loss([
        { ...removed, lossPerYearTinybar: "614936023236060" },
        { ...over, lossPerYearTinybar: "993344861880375" },
      ]),
    ).toBe("1608280885116435");
    // The over-cap count is shown, so its loss must be too; otherwise no loss sentence at all.
    expect(
      loss([
        { ...removed, lossPerYearTinybar: "5" },
        { ...over, lossPerYearTinybar: null },
      ]),
    ).toBeUndefined();
    expect(loss([{ ...removed, lossPerYearTinybar: "5" }, over])).toBeUndefined();
    expect(
      loss([
        { ...removed, lossPerYearTinybar: null },
        { ...over, lossPerYearTinybar: "5" },
      ]),
    ).toBeUndefined();
    // Without an over-cap count, the removed loss stands alone.
    expect(loss([{ ...removed, lossPerYearTinybar: "5" }])).toBe("5");
    expect(loss([{ ...removed, lossPerYearTinybar: "0" }])).toBeUndefined();
    expect(loss([{ ...removed, lossPerYearTinybar: "-5" }])).toBeUndefined();
  });

  it("falls back (undefined) when the reading is withheld, small or missing", () => {
    expect(crawlReading(res([{ segment: "removed", accounts: 2962, stakeTinybar: null }]))).toBeUndefined();
    expect(crawlReading(res([{ segment: "removed", accounts: "<5", stakeTinybar: null }]))).toBeUndefined();
    expect(crawlReading(res([{ segment: "removed", accounts: 0, stakeTinybar: "0" }]))).toBeUndefined();
    expect(crawlReading(res([{ segment: "fine", accounts: 9, stakeTinybar: "1" }]))).toBeUndefined();
  });
});
