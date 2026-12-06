import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Account } from "@restaker/core";
import { AccountSchema, checkAccount, parseMirrorJson } from "@restaker/core";
import type { AccountScanRow, ScanRowLite } from "@restaker/db";
import { accountScans, createDb, storeAccountScan } from "@restaker/db";
import { Mirror } from "@restaker/hedera";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { migrateDatabase } from "../../../../packages/db/src/migrate.ts";
import {
  periodRoutes,
  startReplayServer,
  type ReplayServer,
} from "../../../../packages/hedera/test/replay-server.ts";
import { FileArchive } from "../archive/file-archive.ts";
import { StaleSnapshotError } from "./crawl-accounts.ts";
import { loadArchivedSnapshot } from "./report.ts";
import type { ScanSource } from "./segment-stats.ts";
import { dbScanSource, runSegmentStats, SegmentStatsError } from "./segment-stats.ts";
import { runSnapshotJob } from "./snapshot.ts";

// Real mainnet period 20792 (2026-12-05): R = 4967. Removed node IDs include 3, 13 and 27; node 20 is
// at 206.8% of max_stake, node 4 at 99.1% (watch), node 6 at 31%.
const PD = 20792;
const SCAN = 1_796_436_000n; // 2026-12-05T02:00:00Z
const FX = join(import.meta.dirname, "../../../../packages/core/test/fixtures/mainnet/pd-20792");
const fx = (name: string) => readFileSync(join(FX, name), "utf8");
const real = (name: string) => AccountSchema.parse(parseMirrorJson(fx(name)));
const HBAR = 100_000_000n;

let server: ReplayServer;
let dir: string;
let archive: FileArchive;
let rows: ScanRowLite[];

beforeAll(async () => {
  server = await startReplayServer(periodRoutes(PD));
});
afterAll(() => server.close());
beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "restaker-segstats-"));
  archive = new FileArchive(dir);
  const mirror = new Mirror([{ name: "replay", baseUrl: server.baseUrl }], {
    retry: { sleep: async () => undefined },
  });
  await runSnapshotJob({ mirror, archive }, { period: PD });
  rows = crawlRows();
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

/**
 * A crawl as runAccountCrawl stores it, classified by the real checker against the real snapshot:
 * the two real staked accounts (0.0.10223690 on removed node 27, the 793.8M-HBAR 0.0.10928850 on
 * node 20), the ten real accounts of the recorded crawl pages (none node-staked), and test accounts.
 */
function crawlRows(): ScanRowLite[] {
  const snapshot = loadArchivedSnapshot(archive, PD);
  const page = z.object({ accounts: z.array(AccountSchema) });
  const accounts: Account[] = [
    real("account-0.0.10223690.json"),
    real("account-0.0.10928850.json"),
    ...page.parse(parseMirrorJson(fx("crawl-10k-page1.json"))).accounts,
    ...page.parse(parseMirrorJson(fx("crawl-10k-page2.json"))).accounts,
  ];
  let n = 0;
  const test = (node: number, hbar: bigint, count: number) => {
    for (let i = 0; i < count; i++) {
      accounts.push({
        account: `0.0.${999_400_000 + n++}`,
        balance: { balance: hbar * HBAR + 12_345n, timestamp: "1796436000.000000000" },
        deleted: false,
        decline_reward: false,
        pending_reward: 0n,
        staked_node_id: node,
        staked_account_id: null,
        stake_period_start: "1796342400.000000000",
      });
    }
  };
  test(27, 300_000n, 5); // node 27: six accounts with the real one, none above half the stake
  test(3, 50_000n, 5); // node 3: exactly five
  test(13, 20_000n, 2); // node 13: two, too few to publish
  test(20, 1_000_000n, 5); // over-cap with the real 793.8M whale: dominated
  test(4, 40_000n, 3); // watch: three
  return accounts.map((a) => {
    const r = checkAccount(a, snapshot);
    return {
      accountId: a.account,
      balance: a.balance.balance,
      stakedNodeId: a.staked_node_id,
      declineReward: a.decline_reward,
      stakePeriodStart: a.stake_period_start,
      segment: r.segment,
    };
  });
}

const memoryScans = (byScan: Map<bigint, ScanRowLite[]>): ScanSource => ({
  latestScanId: async () => [...byScan.keys()].sort((a, b) => (a < b ? 1 : -1))[0],
  async *rowPages(scanId) {
    const all = byScan.get(scanId) ?? [];
    for (let i = 0; i < all.length; i += 7) yield all.slice(i, i + 7);
  },
});

const loss = (hbar: bigint) => ((hbar * 4_967n * 365n) / HBAR).toString();

describe("runSegmentStats (real mainnet period 20792)", () => {
  it("publishes aggregate totals only, with small and dominated buckets withheld", async () => {
    const out = join(dir, "public", "segments.json");
    const s = await runSegmentStats({ archive, scans: memoryScans(new Map([[SCAN, rows]])) }, { out });
    expect(s).toEqual({
      kind: "restaker.segment-stats",
      version: 1,
      period: PD,
      date: "2026-12-05",
      scannedAt: "2026-12-05T02:00:00.000Z",
      crawlThresholdHbar: "10000",
      networkRate: "4967",
      bufferBps: 1000,
      accountsScanned: 32,
      segments: {
        // 1,074,882 + 5 × 300,000 + 5 × 50,000 + 2 × 20,000 HBAR, all earning 0 against R
        removed: { accounts: 13, stakeHbar: "2864882", lossPerYearHbar: loss(2_864_882n) },
        // The 793.8M-HBAR account holds > 50% of the segment: count only
        "over-cap": { accounts: 6, stakeHbar: null, lossPerYearHbar: null },
        stale: { accounts: 0, stakeHbar: null, lossPerYearHbar: null },
        watch: { accounts: "<5", stakeHbar: null, lossPerYearHbar: null },
      },
      removedNodes: [
        { nodeId: 27, accounts: 6, stakeHbar: "2574882" },
        // Node 13 alone could be subtracted back out of the segment total, so node 3 is withheld too
        { nodeId: 3, accounts: "hidden", stakeHbar: null },
        { nodeId: 13, accounts: "<5", stakeHbar: null },
      ],
      otherRemovedNodes: { nodes: 2, accounts: 7, stakeHbar: "290000" },
      suppression: { minAccounts: 5, dominanceBps: 5000 },
    });

    const text = readFileSync(out, "utf8");
    expect(JSON.parse(text)).toEqual(s);
    // Nothing that names an account: no entity ID anywhere in the public file
    expect(text).not.toMatch(/\d+\.\d+\.\d+/);
    expect(text).not.toContain("10223690");
  });

  it("takes the newest scan by default and reads the recorded threshold", async () => {
    const older = rows.filter((r) => r.segment === "removed" && r.stakedNodeId === 27);
    const scans = memoryScans(
      new Map([
        [SCAN - 60n, older],
        [SCAN, rows],
      ]),
    );
    expect((await runSegmentStats({ archive, scans })).accountsScanned).toBe(32);
    const s = await runSegmentStats(
      { archive, scans },
      { scanId: SCAN - 60n, crawlThresholdTinybar: 1_000n * HBAR },
    );
    expect(s).toMatchObject({
      accountsScanned: 6,
      crawlThresholdHbar: "1000",
      segments: { removed: { accounts: 6, stakeHbar: "2574882" } },
      removedNodes: [{ nodeId: 27, accounts: 6, stakeHbar: "2574882" }],
      otherRemovedNodes: null,
    });
  });

  it("withholds every removed-node row when the only safe total is the segment itself", async () => {
    // Node 27's six accounts alone, plus two on node 13: hiding node 13 forces node 27 out too
    const few = rows.filter((r) => r.segment === "removed" && r.stakedNodeId !== 3);
    const s = await runSegmentStats({ archive, scans: memoryScans(new Map([[SCAN, few]])) });
    expect(s.segments.removed).toEqual({
      accounts: 8,
      stakeHbar: "2614882",
      lossPerYearHbar: loss(2_614_882n),
    });
    expect(s.removedNodes).toEqual([
      { nodeId: 27, accounts: "hidden", stakeHbar: null },
      { nodeId: 13, accounts: "<5", stakeHbar: null },
    ]);
    expect(s.otherRemovedNodes).toEqual({ nodes: 2, accounts: 8, stakeHbar: "2614882" });
  });

  it("refuses without a stored scan, with an empty scan, or without the period's snapshot", async () => {
    await expect(runSegmentStats({ archive, scans: memoryScans(new Map()) })).rejects.toThrow(
      SegmentStatsError,
    );
    await expect(runSegmentStats({ archive, scans: memoryScans(new Map([[SCAN, []]])) })).rejects.toThrow(
      "holds no accounts",
    );
    const tomorrow = SCAN + 86_400n;
    await expect(
      runSegmentStats({ archive, scans: memoryScans(new Map([[tomorrow, rows]])) }),
    ).rejects.toThrow(StaleSnapshotError);
  });
});

const ownerUrl = process.env["TEST_MIGRATION_DATABASE_URL"];
const appUrl = process.env["TEST_DATABASE_URL"];

describe.skipIf(!ownerUrl || !appUrl)("runSegmentStats from Postgres (live database)", () => {
  let conn: ReturnType<typeof createDb>;
  // A scan key inside period 20792 that no other suite uses (23:59:52 UTC)
  const ID = 1_796_515_192n;
  const clean = () => conn.db.delete(accountScans).where(eq(accountScans.scanId, ID));
  beforeAll(async () => {
    await migrateDatabase(ownerUrl ?? "");
    conn = createDb(appUrl ?? "");
    await clean();
  });
  afterAll(async () => {
    await clean();
    await conn.close();
  });

  it("aggregates a stored scan page by page", async () => {
    const stored: AccountScanRow[] = rows.map((r) => ({ ...r, scanId: ID }));
    expect(await storeAccountScan(conn.db, stored)).toBe(32);
    const s = await runSegmentStats({ archive, scans: dbScanSource(conn.db) }, { scanId: ID });
    expect(s).toMatchObject({
      period: PD,
      scannedAt: "2026-12-05T23:59:52.000Z",
      accountsScanned: 32,
      segments: { removed: { accounts: 13, stakeHbar: "2864882" }, "over-cap": { accounts: 6 } },
      otherRemovedNodes: { nodes: 2, accounts: 7, stakeHbar: "290000" },
    });
  });
});
