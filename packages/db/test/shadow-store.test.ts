import { eq, inArray } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { migrateDatabase } from "../src/migrate.ts";
import { accountScans, clients, proposals } from "../src/schema.ts";
import { scanRowPages, shadowProposals } from "../src/shadow-store.ts";
import { createDb } from "../src/store.ts";

const ownerUrl = process.env["TEST_MIGRATION_DATABASE_URL"];
const appUrl = process.env["TEST_DATABASE_URL"];

// Test-only accounts and periods far from any real one (real periods are ~20.8k, scans ~1.8e9).
const A = "0.0.999300001";
const B = "0.0.999300002";
const PD = 90_001;
const SCAN = 7_000_000_000_301n;

const proposal = (pd: number, accountId: string, state: "open" | "executed" | "expired") => ({
  id: `${pd}:${accountId}`,
  pd,
  accountId,
  fromNode: 27,
  toNode: 49,
  stake: 107_488_200_000_000n,
  rFrom: 0n,
  rTo: 4_967n,
  gainDay: 5_338_938_894n,
  forfeit: 0n,
  algo: "wf-v1",
  snapshotSha: "a".repeat(64),
  state,
  expiresAt: new Date("2026-12-05T23:45:00Z"),
});

describe.skipIf(!ownerUrl || !appUrl)("shadow store (live database)", () => {
  let conn: ReturnType<typeof createDb>;
  const clean = async () => {
    await conn.db.delete(proposals).where(inArray(proposals.accountId, [A, B]));
    await conn.db.delete(clients).where(inArray(clients.accountId, [A, B]));
    await conn.db.delete(accountScans).where(eq(accountScans.scanId, SCAN));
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

  it("reads every proposal of a period range, whatever its state, in (period, account) order", async () => {
    await conn.db.insert(clients).values([
      { accountId: A, walletKind: "manual" },
      { accountId: B, walletKind: "manual" },
    ]);
    await conn.db
      .insert(proposals)
      .values([
        proposal(PD, B, "expired"),
        proposal(PD, A, "executed"),
        proposal(PD + 1, A, "expired"),
        proposal(PD + 3, B, "open"),
      ]);

    const rows = (await shadowProposals(conn.db, PD, PD + 2)).filter((r) => [A, B].includes(r.accountId));
    expect(rows.map((r) => [r.pd, r.accountId, r.state])).toEqual([
      [PD, A, "executed"],
      [PD, B, "expired"],
      [PD + 1, A, "expired"],
    ]);
    expect(rows[0]).toEqual({
      id: `${PD}:${A}`,
      pd: PD,
      accountId: A,
      fromNode: 27,
      toNode: 49,
      stake: 107_488_200_000_000n,
      rFrom: 0n,
      rTo: 4_967n,
      gainDay: 5_338_938_894n,
      forfeit: 0n,
      algo: "wf-v1",
      snapshotSha: "a".repeat(64),
      state: "executed",
    });
    expect(await shadowProposals(conn.db, PD + 4, PD + 9)).toEqual([]);
  });

  it("pages through one stored scan by account ID without skipping or repeating", async () => {
    const ids = Array.from({ length: 23 }, (_, i) => `0.0.${880_000 + i}`);
    await conn.db.insert(accountScans).values(
      ids.map((accountId, i) => ({
        scanId: SCAN,
        accountId,
        balance: 1_000_000_000_000n + BigInt(i),
        stakedNodeId: i % 2 === 0 ? 27 : null,
        declineReward: false,
        stakePeriodStart: null,
        segment: i % 2 === 0 ? ("removed" as const) : ("not-node-staked" as const),
      })),
    );
    const pages: number[] = [];
    const seen: string[] = [];
    for await (const page of scanRowPages(conn.db, SCAN, 10)) {
      pages.push(page.length);
      seen.push(...page.map((r) => r.accountId));
    }
    expect(pages).toEqual([10, 10, 3]);
    expect(seen).toEqual([...ids].sort());
    const first = (await scanRowPages(conn.db, SCAN, 50).next()).value;
    expect(first?.[0]).toEqual({
      accountId: "0.0.880000",
      balance: 1_000_000_000_000n,
      stakedNodeId: 27,
      declineReward: false,
      stakePeriodStart: null,
      segment: "removed",
    });
    // A page size that divides the scan exactly ends with no empty page
    const exact: number[] = [];
    for await (const page of scanRowPages(conn.db, SCAN, 23)) exact.push(page.length);
    expect(exact).toEqual([23]);
    await expect(scanRowPages(conn.db, SCAN, 0).next()).rejects.toThrow(RangeError);
  });
});
