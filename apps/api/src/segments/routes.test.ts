import Fastify from "fastify";
import { describe, expect, it } from "vitest";
import type { SegmentScan, SegmentStore } from "./routes.ts";
import { publicSegment, registerSegmentRoutes, SEGMENT_ORDER } from "./routes.ts";
import { createPublishedSegmentStore } from "./published-store.ts";
import { PUBLISHED_SEGMENTS } from "./published-snapshot.ts";

const HBAR = 100_000_000n;
// The crawl's printed loss per year, tinybar (scan-losses recomputes the same from the stored rows)
const REMOVED_LOSS = 614_936_023_236_060n;
const OVER_CAP_LOSS = 993_344_861_880_375n;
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
  losses: new Map([
    ["removed", REMOVED_LOSS],
    ["over-cap", OVER_CAP_LOSS],
    ["stale", 0n],
    ["watch", 0n],
    ["declined", 0n],
    ["not-node-staked", 0n],
    ["fine", 0n],
  ]),
};

/** The same scan without the withheld buckets: every row is public. */
const PUBLIC_ONLY: SegmentScan = {
  ...SCAN,
  totals: SCAN.totals.filter((t) => t.segment !== "stale" && t.segment !== "declined"),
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
      lossPerYearTinybar: "614936023236060",
    });
    expect(body.segments[1]).toEqual({
      segment: "over-cap",
      accounts: 5497,
      stakeTinybar: (2_325_496_833n * HBAR).toString(),
      lossPerYearTinybar: "993344861880375",
    });
    expect(body.segments.find((s: { segment: string }) => s.segment === "watch")).toEqual({
      segment: "watch",
      accounts: 0,
      stakeTinybar: "0",
      lossPerYearTinybar: "0",
    });
    // The withheld buckets (stale, declined) together are dominated by one account, so a total would
    // give their combined stake away by subtraction: the stake and loss totals are withheld too.
    expect(body.totals).toEqual({
      accounts: 2962 + 5497 + 7777 + 66 + 3,
      stakeTinybar: null,
      lossPerYearTinybar: null,
    });
    // Nothing per account, and the dominance input is never sent.
    expect(res.body).not.toContain("maxBalance");
    expect(res.body).not.toMatch(/0\.0\.\d/);
  });

  it("withholds small and dominated buckets, their loss with their stake", async () => {
    const body = (await get(SCAN)).json();
    const by = (s: string) => body.segments.find((r: { segment: string }) => r.segment === s);
    expect(by("stale")).toEqual({
      segment: "stale",
      accounts: "<5",
      stakeTinybar: null,
      lossPerYearTinybar: null,
    });
    expect(by("declined")).toEqual({
      segment: "declined",
      accounts: 66,
      stakeTinybar: null,
      lossPerYearTinybar: null,
    });
  });

  it("publishes no loss while none is stored for the scan, and the stake as before", async () => {
    const body = (await get({ ...SCAN, losses: undefined })).json();
    expect(body.segments.every((r: { lossPerYearTinybar: unknown }) => r.lossPerYearTinybar === null)).toBe(
      true,
    );
    expect(body.segments[0]).toMatchObject({
      accounts: 2962,
      stakeTinybar: (338_916_964n * HBAR).toString(),
    });
    expect(body.totals.lossPerYearTinybar).toBeNull();
  });

  it("publishes every total when nothing is withheld", async () => {
    const body = (await get(PUBLIC_ONLY)).json();
    expect(body.totals).toEqual({
      accounts: 2962 + 5497 + 7777,
      stakeTinybar: ((338_916_964n + 2_325_496_833n + 3_027_182_933n) * HBAR).toString(),
      lossPerYearTinybar: (REMOVED_LOSS + OVER_CAP_LOSS).toString(),
    });
  });

  it("publishes totals when the withheld buckets together are safe, and withholds the count when not", async () => {
    const extra = (segment: "stale" | "declined", accounts: number, stake: bigint, maxBalance: bigint) => ({
      segment,
      accounts,
      stake: stake * HBAR,
      maxBalance: maxBalance * HBAR,
    });
    // Two small buckets: each "<5", but 7 accounts together with no dominant one.
    const safe = (
      await get({
        ...PUBLIC_ONLY,
        totals: [...PUBLIC_ONLY.totals, extra("stale", 3, 300n, 120n), extra("declined", 4, 400n, 120n)],
      })
    ).json();
    expect(safe.totals.accounts).toBe(2962 + 5497 + 7777 + 7);
    expect(safe.totals.stakeTinybar).toBe(
      ((338_916_964n + 2_325_496_833n + 3_027_182_933n + 700n) * HBAR).toString(),
    );
    // One small bucket alone: its exact count and stake would follow from the totals.
    const unsafe = (
      await get({ ...PUBLIC_ONLY, totals: [...PUBLIC_ONLY.totals, extra("stale", 3, 300n, 120n)] })
    ).json();
    expect(unsafe.totals).toEqual({ accounts: null, stakeTinybar: null, lossPerYearTinybar: null });
  });

  it("reads a segment missing from a stored loss set as losing nothing", async () => {
    const body = (await get({ ...PUBLIC_ONLY, losses: new Map([["removed", REMOVED_LOSS]]) })).json();
    expect(body.segments[1]).toMatchObject({ segment: "over-cap", lossPerYearTinybar: "0" });
    expect(body.totals.lossPerYearTinybar).toBe(REMOVED_LOSS.toString());
  });

  it("serves a published snapshot as it is, for a deployment without a database", async () => {
    const app = Fastify();
    registerSegmentRoutes(app, { store: createPublishedSegmentStore() });
    const res = await app.inject({ method: "GET", url: "/v1/mainnet/segments" });
    await app.close();
    expect(res.statusCode).toBe(200);
    expect(res.headers["cache-control"]).toBe("public, max-age=300");
    expect(res.json()).toEqual(PUBLISHED_SEGMENTS);
    // The snapshot is a public response: every row in display order, nothing raw.
    expect(PUBLISHED_SEGMENTS.segments.map((r) => r.segment)).toEqual([...SEGMENT_ORDER]);
    expect(res.body).not.toContain("maxBalance");
    expect(res.body).not.toMatch(/0\.0\.\d/);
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
    expect(publicSegment("removed", t(5, 100n, 50n), 9n)).toMatchObject({
      stakeTinybar: "100", // exactly half: shown
      lossPerYearTinybar: "9",
    });
    expect(publicSegment("removed", t(5, 100n, 51n), 9n)).toMatchObject({
      stakeTinybar: null, // more than half: withheld, and the loss with it
      lossPerYearTinybar: null,
    });
    expect(publicSegment("removed", t(4, 100n, 10n), 9n)).toEqual({
      segment: "removed",
      accounts: "<5",
      stakeTinybar: null,
      lossPerYearTinybar: null,
    });
    expect(publicSegment("removed", t(5, 100n, 10n), undefined).lossPerYearTinybar).toBeNull(); // not stored
    expect(publicSegment("removed", undefined, 0n)).toEqual({
      segment: "removed",
      accounts: 0,
      stakeTinybar: "0",
      lossPerYearTinybar: "0",
    });
  });
});
