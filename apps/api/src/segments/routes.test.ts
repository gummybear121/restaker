import Fastify from "fastify";
import { describe, expect, it } from "vitest";
import type { SegmentScan, SegmentStore } from "./routes.ts";
import { publicSegment, registerSegmentRoutes, SEGMENT_ORDER } from "./routes.ts";

const HBAR = 100_000_000n;
// The 2026-12-06 mainnet crawl: scan 1796549859 started 09:37:39 UTC in period 20793.
const SCAN: SegmentScan = {
  scanId: 1_796_549_859n,
  totals: [
    { segment: "removed", accounts: 2962, stake: 338_916_964n * HBAR, maxBalance: 33_000_000n * HBAR },
    { segment: "over-cap", accounts: 5497, stake: 2_325_496_833n * HBAR, maxBalance: 400_000_000n * HBAR },
    { segment: "fine", accounts: 7777, stake: 3_027_182_933n * HBAR, maxBalance: 10_000_000n * HBAR },
    // One account holds most of this bucket: its stake is withheld.
    { segment: "declined", accounts: 66, stake: 4_937_022_108n * HBAR, maxBalance: 4_000_000_000n * HBAR },
    // Too few accounts: count shown as "<5", stake withheld.
    { segment: "stale", accounts: 3, stake: 90_000n * HBAR, maxBalance: 40_000n * HBAR },
  ],
};

const store = (scan: SegmentScan | undefined): SegmentStore => ({ latest: async () => scan });

async function get(scan: SegmentScan | undefined) {
  const app = Fastify();
  registerSegmentRoutes(app, { store: store(scan) });
  const res = await app.inject({ method: "GET", url: "/v1/mainnet/segments" });
  await app.close();
  return res;
}

describe("GET /v1/mainnet/segments", () => {
  it("returns the newest crawl's totals per segment, in display order, with every segment present", async () => {
    const res = await get(SCAN);
    expect(res.statusCode).toBe(200);
    expect(res.headers["cache-control"]).toBe("public, max-age=300");
    const body = res.json();
    expect(body).toMatchObject({
      scanId: "1796549859",
      period: 20793,
      scannedAt: "2026-12-06T09:37:39.000Z",
    });
    expect(body.segments.map((s: { segment: string }) => s.segment)).toEqual([...SEGMENT_ORDER]);
    expect(body.segments[0]).toEqual({
      segment: "removed",
      accounts: 2962,
      stakeTinybar: (338_916_964n * HBAR).toString(),
    });
    expect(body.segments[1]).toEqual({
      segment: "over-cap",
      accounts: 5497,
      stakeTinybar: (2_325_496_833n * HBAR).toString(),
    });
    expect(body.segments.find((s: { segment: string }) => s.segment === "watch")).toEqual({
      segment: "watch",
      accounts: 0,
      stakeTinybar: "0",
    });
    expect(body.totals).toEqual({
      accounts: 2962 + 5497 + 7777 + 66 + 3,
      stakeTinybar: (
        (338_916_964n + 2_325_496_833n + 3_027_182_933n + 4_937_022_108n + 90_000n) *
        HBAR
      ).toString(),
    });
    // Nothing per account, and the dominance input is never sent.
    expect(res.body).not.toContain("maxBalance");
    expect(res.body).not.toMatch(/0\.0\.\d/);
  });

  it("withholds small and dominated buckets", async () => {
    const body = (await get(SCAN)).json();
    const by = (s: string) => body.segments.find((r: { segment: string }) => r.segment === s);
    expect(by("stale")).toEqual({ segment: "stale", accounts: "<5", stakeTinybar: null });
    expect(by("declined")).toEqual({ segment: "declined", accounts: 66, stakeTinybar: null });
  });

  it("is 404, not cached, before any crawl is stored", async () => {
    const res = await get(undefined);
    expect(res.statusCode).toBe(404);
    expect(res.headers["cache-control"]).toBe("no-store");
    expect(res.json()).toMatchObject({ error: "not_found" });
  });

  it("applies the rules at their edges", () => {
    const t = (accounts: number, stake: bigint, maxBalance: bigint) => ({
      segment: "removed" as const,
      accounts,
      stake,
      maxBalance,
    });
    expect(publicSegment("removed", t(5, 100n, 50n)).stakeTinybar).toBe("100"); // exactly half: shown
    expect(publicSegment("removed", t(5, 100n, 51n)).stakeTinybar).toBeNull(); // more than half: withheld
    expect(publicSegment("removed", t(4, 100n, 10n))).toEqual({
      segment: "removed",
      accounts: "<5",
      stakeTinybar: null,
    });
    expect(publicSegment("removed", undefined)).toEqual({
      segment: "removed",
      accounts: 0,
      stakeTinybar: "0",
    });
  });
});
