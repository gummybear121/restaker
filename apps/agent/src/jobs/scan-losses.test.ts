import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Account } from "@restaker/core";
import { AccountSchema, checkAccount, parseMirrorJson, ScanAccumulator } from "@restaker/core";
import type { ScanRowLite, ScanSegmentLoss } from "@restaker/db";
import {
  accountScans,
  accountScanSegments,
  createDb,
  scanSegmentLosses,
  storeAccountScan,
} from "@restaker/db";
import { Mirror } from "@restaker/hedera";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { migrateDatabase } from "../../../../packages/db/src/migrate.ts";
import {
  periodRoutes,
  startReplayServer,
  type ReplayServer,
} from "../../../../packages/hedera/test/replay-server.ts";
import { FileArchive } from "../archive/file-archive.ts";
import { StaleSnapshotError } from "./crawl-accounts.ts";
import { loadArchivedSnapshot } from "./report.ts";
import { dbScanLossStore, runScanLosses } from "./scan-losses.ts";
import type { ScanSource } from "./segment-stats.ts";
import { dbScanSource, SegmentStatsError } from "./segment-stats.ts";
import { runSnapshotJob } from "./snapshot.ts";

// Real mainnet period 20792 (2026-12-05): R = 4967. Node 27 is removed, node 20 is over its max stake,
// node 4 is at 99.1% (watch), node 6 at 31% (fine).
const PD = 20792;
const SCAN = 1_796_436_000n; // 2026-12-05T02:00:00Z
const FX = join(import.meta.dirname, "../../../../packages/core/test/fixtures/mainnet/pd-20792");
const real = (name: string) => AccountSchema.parse(parseMirrorJson(readFileSync(join(FX, name), "utf8")));
const HBAR = 100_000_000n;

let server: ReplayServer;
let dir: string;
let archive: FileArchive;
let accounts: Account[];

beforeAll(async () => {
  server = await startReplayServer(periodRoutes(PD));
});
afterAll(() => server.close());
beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "restaker-scanloss-"));
  archive = new FileArchive(dir);
  const mirror = new Mirror([{ name: "replay", baseUrl: server.baseUrl }], {
    retry: { sleep: async () => undefined },
  });
  await runSnapshotJob({ mirror, archive }, { period: PD });
  accounts = [real("account-0.0.10223690.json"), real("account-0.0.10928850.json")];
  let n = 0;
  const add = (node: number | null, hbar: bigint, count: number, declineReward = false) => {
    for (let i = 0; i < count; i++) {
      accounts.push({
        account: `0.0.${999_500_000 + n++}`,
        balance: { balance: hbar * HBAR + 12_345n, timestamp: "1796436000.000000000" },
        deleted: false,
        decline_reward: declineReward,
        pending_reward: 5n, // not stored: must not change the loss
        staked_node_id: node,
        staked_account_id: null,
        stake_period_start: "1796342400.000000000",
      });
    }
  };
  add(27, 300_000n, 3); // removed
  add(20, 1_000_000n, 2); // over-cap
  add(4, 40_000n, 2); // watch
  add(6, 25_000n, 2); // fine
  add(6, 50_000n, 1, true); // declined
  add(null, 70_000n, 1); // not node-staked
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

/** The accounts as the crawl stores them, and the accumulator totals the crawl prints. */
function crawl() {
  const snapshot = loadArchivedSnapshot(archive, PD);
  const acc = new ScanAccumulator(PD);
  const rows: ScanRowLite[] = accounts.map((a) => {
    const r = checkAccount(a, snapshot);
    acc.add(r);
    return {
      accountId: a.account,
      balance: a.balance.balance,
      stakedNodeId: a.staked_node_id,
      declineReward: a.decline_reward,
      stakePeriodStart: a.stake_period_start,
      segment: r.segment,
    };
  });
  return { rows, summary: acc.summary() };
}

const memoryScans = (byScan: Map<bigint, ScanRowLite[]>): ScanSource => ({
  latestScanId: async () => [...byScan.keys()].sort((a, b) => (a < b ? 1 : -1))[0],
  async *rowPages(scanId) {
    const all = byScan.get(scanId) ?? [];
    for (let i = 0; i < all.length; i += 3) yield all.slice(i, i + 3);
  },
});

function memoryStore() {
  const stored = new Map<bigint, readonly ScanSegmentLoss[]>();
  return { stored, store: async (id: bigint, rows: readonly ScanSegmentLoss[]) => void stored.set(id, rows) };
}

describe("runScanLosses (real mainnet period 20792)", () => {
  it("recomputes exactly the crawl's loss per segment from the stored rows and stores every segment", async () => {
    const { rows, summary } = crawl();
    const { stored, store } = memoryStore();
    const r = await runScanLosses({ archive, scans: memoryScans(new Map([[SCAN, rows]])), store });
    expect(r).toMatchObject({ scanId: SCAN, period: PD, accounts: rows.length, reclassified: 0 });

    const crawled = Object.fromEntries(Object.entries(summary.segments).map(([s, t]) => [s, t.lossPerYear]));
    expect(r.lossPerYear).toEqual(crawled);
    // Removed: 1,074,882 HBAR (the real account) + 3 × 300,000 HBAR, all earning 0 against R = 4967
    expect(r.lossPerYear.removed).toBe((1_074_882n + 900_000n) * 4_967n * 365n);
    expect(r.lossPerYear["over-cap"]).toBeGreaterThan(0n);
    for (const s of ["declined", "not-node-staked", "fine"] as const) expect(r.lossPerYear[s]).toBe(0n);

    expect(stored.get(SCAN)?.map((x) => x.segment)).toEqual([
      "removed",
      "over-cap",
      "stale",
      "watch",
      "declined",
      "not-node-staked",
      "fine",
    ]);
    expect(stored.get(SCAN)?.find((x) => x.segment === "removed")?.lossPerYear).toBe(r.lossPerYear.removed);
  });

  it("totals by the stored segment and counts rows the re-check would classify otherwise", async () => {
    const { rows } = crawl();
    const removed = rows.find((x) => x.segment === "removed");
    if (!removed) throw new Error("fixture has a removed account");
    const relabelled = rows.map((x) => (x === removed ? { ...x, segment: "fine" as const } : x));
    const { store } = memoryStore();
    const r = await runScanLosses({ archive, scans: memoryScans(new Map([[SCAN, relabelled]])), store });
    expect(r.reclassified).toBe(1);
    expect(r.lossPerYear.fine).toBe((removed.balance / HBAR) * 4_967n * 365n);
  });

  it("takes the newest scan by default, or the one asked for", async () => {
    const { rows } = crawl();
    const { stored, store } = memoryStore();
    const scans = memoryScans(
      new Map([
        [SCAN - 60n, rows.slice(0, 1)],
        [SCAN, rows],
      ]),
    );
    expect((await runScanLosses({ archive, scans, store })).scanId).toBe(SCAN);
    expect((await runScanLosses({ archive, scans, store }, { scanId: SCAN - 60n })).accounts).toBe(1);
    expect([...stored.keys()].sort()).toEqual([SCAN - 60n, SCAN]);
  });

  it("refuses without a stored scan, with an empty scan, or without the period's snapshot, storing nothing", async () => {
    const { rows } = crawl();
    const { stored, store } = memoryStore();
    await expect(runScanLosses({ archive, scans: memoryScans(new Map()), store })).rejects.toThrow(
      SegmentStatsError,
    );
    await expect(
      runScanLosses({ archive, scans: memoryScans(new Map([[SCAN, []]])), store }),
    ).rejects.toThrow("holds no accounts");
    await expect(
      runScanLosses({ archive, scans: memoryScans(new Map([[SCAN + 86_400n, rows]])), store }),
    ).rejects.toThrow(StaleSnapshotError);
    expect(stored.size).toBe(0);
  });
});

const ownerUrl = process.env["TEST_MIGRATION_DATABASE_URL"];
const appUrl = process.env["TEST_DATABASE_URL"];

describe.skipIf(!ownerUrl || !appUrl)("runScanLosses over Postgres (live database)", () => {
  let conn: ReturnType<typeof createDb>;
  // A scan key inside period 20792 that no other suite uses (23:58:20 UTC)
  const ID = 1_796_515_100n;
  const clean = async () => {
    await conn.db.delete(accountScans).where(eq(accountScans.scanId, ID));
    await conn.db.delete(accountScanSegments).where(eq(accountScanSegments.scanId, ID));
  };
  beforeAll(async () => {
    await migrateDatabase(ownerUrl ?? "");
    conn = createDb(appUrl ?? "");
    await clean();
  });
  afterAll(async () => {
    await clean();
    await conn.close();
  });

  it("reads a stored scan page by page and stores its losses idempotently", async () => {
    const { rows, summary } = crawl();
    expect(
      await storeAccountScan(
        conn.db,
        rows.map((x) => ({ ...x, scanId: ID })),
      ),
    ).toBe(rows.length);
    const deps = { archive, scans: dbScanSource(conn.db), store: dbScanLossStore(conn.db) };
    const r = await runScanLosses(deps, { scanId: ID });
    const losses = await scanSegmentLosses(conn.db, ID);
    expect(losses?.size).toBe(7);
    expect(losses?.get("removed")).toBe(summary.segments.removed.lossPerYear);
    expect(losses?.get("over-cap")).toBe(summary.segments["over-cap"].lossPerYear);
    expect(losses?.get("fine")).toBe(0n);
    // Again: same values, still one row per segment
    expect(await runScanLosses(deps, { scanId: ID })).toEqual(r);
    expect(await scanSegmentLosses(conn.db, ID)).toEqual(losses);
  });
});
