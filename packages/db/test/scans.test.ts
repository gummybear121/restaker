import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { migrateDatabase } from "../src/migrate.ts";
import {
  latestScanId,
  oracleCandidates,
  removedNodeStake,
  scanSegmentLosses,
  segmentTotals,
  storeAccountScan,
  storeScanSegmentLosses,
  type AccountScanRow,
} from "../src/scans.ts";
import { accountScans, accountScanSegments } from "../src/schema.ts";
import { createDb } from "../src/store.ts";

const ownerUrl = process.env["TEST_MIGRATION_DATABASE_URL"];
const appUrl = process.env["TEST_DATABASE_URL"];
// Scan IDs far in the future so they sort after any real scan and never collide with one
const SCAN_A = 9_000_000_000_001n;
const SCAN_B = 9_000_000_000_002n;

const row = (
  scanId: bigint,
  accountId: string,
  balance: bigint,
  node: number | null,
  segment: AccountScanRow["segment"],
) =>
  ({
    scanId,
    accountId,
    balance,
    stakedNodeId: node,
    declineReward: false,
    stakePeriodStart: null,
    segment,
  }) satisfies AccountScanRow;

describe.skipIf(!ownerUrl || !appUrl)("account scans (live database)", () => {
  let conn: ReturnType<typeof createDb>;
  const clean = async () => {
    for (const id of [SCAN_A, SCAN_B]) {
      await conn.db.delete(accountScans).where(eq(accountScans.scanId, id));
      await conn.db.delete(accountScanSegments).where(eq(accountScanSegments.scanId, id));
    }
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

  it("stores a scan idempotently and sums removed-node stake exactly, largest first", async () => {
    const big = 9_007_199_254_740_993n; // 2^53 + 1
    const rows = [
      row(SCAN_A, "0.0.1001", 107_488_200_000_000n, 27, "removed"),
      row(SCAN_A, "0.0.1002", 1_000_000_000_000n, 27, "removed"),
      row(SCAN_A, "0.0.1003", big, 3, "removed"),
      row(SCAN_A, "0.0.1004", 5_000_000_000_000n, 20, "over-cap"),
      row(SCAN_A, "0.0.1005", 2_000_000_000_000n, null, "not-node-staked"),
    ];
    expect(await storeAccountScan(conn.db, rows)).toBe(5);
    expect(await storeAccountScan(conn.db, rows)).toBe(0); // already stored

    // 2^53 + 1 tinybar ≈ 90M HBAR on node 3 outweighs node 27's two accounts
    expect(await removedNodeStake(conn.db, SCAN_A)).toEqual([
      { nodeId: 3, accounts: 1, balance: big },
      { nodeId: 27, accounts: 2, balance: 108_488_200_000_000n },
    ]);
  });

  it("finds the newest scan and keeps scans apart", async () => {
    await storeAccountScan(conn.db, [row(SCAN_B, "0.0.1001", 1_000_000_000_000n, 27, "removed")]);
    expect(await latestScanId(conn.db)).toBe(SCAN_B);
    expect(await removedNodeStake(conn.db, SCAN_B)).toEqual([
      { nodeId: 27, accounts: 1, balance: 1_000_000_000_000n },
    ]);
  });

  it("lists rate-oracle candidates: node-staked, rewards on, largest first, ties by account ID", async () => {
    await conn.db.delete(accountScans).where(eq(accountScans.scanId, SCAN_B));
    await storeAccountScan(conn.db, [
      row(SCAN_B, "0.0.2001", 5_000_000_000_000n, 7, "watch"),
      row(SCAN_B, "0.0.2002", 9_000_000_000_000n, 7, "watch"),
      row(SCAN_B, "0.0.2003", 5_000_000_000_000n, 7, "watch"),
      { ...row(SCAN_B, "0.0.2004", 99_000_000_000_000n, 7, "watch"), declineReward: true },
      row(SCAN_B, "0.0.2005", 99_000_000_000_000n, 8, "watch"),
      row(SCAN_B, "0.0.2006", 99_000_000_000_000n, null, "not-node-staked"),
    ]);
    expect(await oracleCandidates(conn.db, SCAN_B, 7, 10)).toEqual([
      { accountId: "0.0.2002", balance: 9_000_000_000_000n },
      { accountId: "0.0.2001", balance: 5_000_000_000_000n },
      { accountId: "0.0.2003", balance: 5_000_000_000_000n },
    ]);
    expect(await oracleCandidates(conn.db, SCAN_B, 7, 1)).toHaveLength(1);
    expect(await oracleCandidates(conn.db, SCAN_A, 7, 10)).toEqual([]);
  });

  it("totals accounts, stake and the largest balance per segment of one scan", async () => {
    await conn.db.delete(accountScans).where(eq(accountScans.scanId, SCAN_B));
    await storeAccountScan(conn.db, [
      row(SCAN_B, "0.0.3001", 7_000_000_000_000n, 27, "removed"),
      row(SCAN_B, "0.0.3002", 3_000_000_000_000n, 27, "removed"),
      row(SCAN_B, "0.0.3003", 9_007_199_254_740_993n, 20, "over-cap"),
      row(SCAN_B, "0.0.3004", 1_000_000_000_000n, null, "not-node-staked"),
    ]);
    const totals = await segmentTotals(conn.db, SCAN_B);
    expect([...totals].sort((a, b) => a.segment.localeCompare(b.segment))).toEqual([
      { segment: "not-node-staked", accounts: 1, stake: 1_000_000_000_000n, maxBalance: 1_000_000_000_000n },
      { segment: "over-cap", accounts: 1, stake: 9_007_199_254_740_993n, maxBalance: 9_007_199_254_740_993n },
      { segment: "removed", accounts: 2, stake: 10_000_000_000_000n, maxBalance: 7_000_000_000_000n },
    ]);
    expect(await segmentTotals(conn.db, 9_000_000_000_099n)).toEqual([]);
  });

  it("stores more rows than one insert chunk", async () => {
    await conn.db.delete(accountScans).where(eq(accountScans.scanId, SCAN_B));
    const many = Array.from({ length: 2_345 }, (_, i) =>
      row(SCAN_B, `0.0.${200_000 + i}`, 1_000_000_000_000n, 13, "removed"),
    );
    expect(await storeAccountScan(conn.db, many)).toBe(2_345);
    expect(await removedNodeStake(conn.db, SCAN_B)).toEqual([
      { nodeId: 13, accounts: 2_345, balance: 2_345_000_000_000_000n },
    ]);
  });

  it("stores each scan's loss per segment idempotently, exactly, and keeps scans apart", async () => {
    expect(await scanSegmentLosses(conn.db, SCAN_A)).toBeUndefined();
    const big = 993_344_861_880_375_000_000n; // past int8: NUMERIC(30,0) keeps every digit
    await storeScanSegmentLosses(conn.db, SCAN_A, [
      { segment: "removed", lossPerYear: 614_936_023_236_060n },
      { segment: "over-cap", lossPerYear: big },
      { segment: "fine", lossPerYear: 0n },
    ]);
    const expected = new Map([
      ["removed", 614_936_023_236_060n],
      ["over-cap", big],
      ["fine", 0n],
    ]);
    expect(await scanSegmentLosses(conn.db, SCAN_A)).toEqual(expected);

    // Storing again changes nothing; a recomputed value replaces the stored one
    await storeScanSegmentLosses(conn.db, SCAN_A, [
      { segment: "removed", lossPerYear: 614_936_023_236_060n },
    ]);
    expect(await scanSegmentLosses(conn.db, SCAN_A)).toEqual(expected);
    await storeScanSegmentLosses(conn.db, SCAN_A, [{ segment: "fine", lossPerYear: 7n }]);
    expect((await scanSegmentLosses(conn.db, SCAN_A))?.get("fine")).toBe(7n);

    await storeScanSegmentLosses(conn.db, SCAN_B, []); // nothing to store: still nothing stored
    expect(await scanSegmentLosses(conn.db, SCAN_B)).toBeUndefined();
    await storeScanSegmentLosses(conn.db, SCAN_B, [{ segment: "stale", lossPerYear: 1n }]);
    expect(await scanSegmentLosses(conn.db, SCAN_B)).toEqual(new Map([["stale", 1n]]));
    expect((await scanSegmentLosses(conn.db, SCAN_A))?.size).toBe(3);
  });
});
