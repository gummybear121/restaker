import { readFileSync } from "node:fs";
import { join } from "node:path";
import { eq, gte, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { migrateDatabase } from "../src/migrate.ts";
import { networkSnapshots, nodes, nodeSnapshots, periods } from "../src/schema.ts";
import { createDb, storePeriod, type Db, type PeriodRecord } from "../src/store.ts";

const ownerUrl = process.env["TEST_MIGRATION_DATABASE_URL"];
const appUrl = process.env["TEST_DATABASE_URL"];
const PD = 99_998;
const FAKE_NODE = 9_000; // node ids far from real ones
const FX = join(import.meta.dirname, "../../core/test/fixtures/mainnet/pd-20792");
const stakeText = readFileSync(join(FX, "network-stake.json"), "utf8");
const pageText = readFileSync(join(FX, "network-nodes-1.json"), "utf8");

const record = (digest: string, pd = PD): PeriodRecord => ({
  pd,
  fromTs: "1796428800.000000000",
  detectedAt: new Date("2026-12-05T00:00:21Z"),
  nodestakeupdateTx: "0.0.194305-1796428799-010295687",
  digest,
  stake: {
    text: stakeText,
    sha256: "a".repeat(64),
    R: 4967n,
    maxTotalReward: 4967n * 8_962_540_421n,
    unreserved: 9_791_158_348_215_106n,
    b: "1",
  },
  nodePages: [{ page: 1, text: pageText, sha256: "b".repeat(64), source: "test" }],
  nodes: [{ nodeId: FAKE_NODE, accountId: "0.0.9003", description: `seen ${pd}` }],
});

async function clean(db: Db): Promise<void> {
  for (const pd of [PD, PD - 1]) {
    await db.delete(nodeSnapshots).where(eq(nodeSnapshots.pd, pd));
    await db.delete(networkSnapshots).where(eq(networkSnapshots.pd, pd));
    await db.delete(periods).where(eq(periods.pd, pd));
  }
  await db.delete(nodes).where(gte(nodes.nodeId, FAKE_NODE));
}

describe.skipIf(!ownerUrl || !appUrl)("storePeriod (live database)", () => {
  let conn: ReturnType<typeof createDb>;

  beforeAll(async () => {
    await migrateDatabase(ownerUrl ?? "");
    conn = createDb(appUrl ?? "");
    await clean(conn.db);
  });
  afterAll(async () => {
    await clean(conn.db);
    await conn.close();
  });

  it("stores a period once, then reports unchanged or conflict without writing", async () => {
    expect(await storePeriod(conn.db, record("d".repeat(64)))).toBe("inserted");
    expect(await storePeriod(conn.db, record("d".repeat(64)))).toBe("unchanged");
    expect(await storePeriod(conn.db, record("e".repeat(64)))).toBe("conflict");
    const [row] = await conn.db.select().from(networkSnapshots).where(eq(networkSnapshots.pd, PD));
    expect(row?.digest).toBe("d".repeat(64));
  });

  it("keeps numbers above 2^53 exact inside the raw jsonb", async () => {
    const res = await conn.db.execute<{ v: string }>(
      sql`select raw->>'unreserved_staking_reward_balance' as v from network_snapshots where pd = ${PD}`,
    );
    expect(res.rows[0]?.v).toBe("9791158348215106");
  });

  it("tracks first and last sighting of a node across periods, in any order", async () => {
    expect(await storePeriod(conn.db, record("f".repeat(64), PD - 1))).toBe("inserted");
    const [n] = await conn.db.select().from(nodes).where(eq(nodes.nodeId, FAKE_NODE));
    expect(n?.firstSeenPd).toBe(PD - 1);
    expect(n?.lastSeenPd).toBe(PD);
    expect(n?.description).toBe(`seen ${PD}`); // the older period does not overwrite newer details
  });
});
