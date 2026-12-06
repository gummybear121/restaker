import { like } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { migrateDatabase } from "../src/migrate.ts";
import { latestNetworkConfig, NetworkConfigRecordError, recordNetworkConfig } from "../src/network-config.ts";
import { networkConfig } from "../src/schema.ts";
import { createDb, type Db } from "../src/store.ts";

const ownerUrl = process.env["TEST_MIGRATION_DATABASE_URL"];
const appUrl = process.env["TEST_DATABASE_URL"];
const PREFIX = "test-network-config:";
const SHA_A = "a".repeat(64);
const SHA_B = "b".repeat(64);

const SETTINGS = {
  "staking.perHbarRewardRate": "6849",
  "staking.maxStakeRewarded": "650000000000000000",
  "scheduling.whitelist": "CryptoTransfer,CryptoUpdate",
  "hooks.hooksEnabled": "false",
};

describe("recordNetworkConfig input checks", () => {
  // The checks run before any query, so no database is needed.
  const db = {} as Db;
  const ok = { readAt: new Date("2026-12-06T00:00:00Z"), source: `${PREFIX}x`, settings: {}, sha256: SHA_A };
  it.each([
    ["an uppercase sha256", { ...ok, sha256: "A".repeat(64) }],
    ["a short sha256", { ...ok, sha256: "ab" }],
    ["an empty source", { ...ok, source: "" }],
    ["an invalid date", { ...ok, readAt: new Date("nope") }],
    ["a non-string setting", { ...ok, settings: { a: 1 } as unknown as Record<string, string> }],
    ["an empty paymentTx", { ...ok, paymentTx: "" }],
  ])("rejects %s", async (_label, rec) => {
    await expect(recordNetworkConfig(db, rec)).rejects.toThrow(NetworkConfigRecordError);
  });
});

describe.skipIf(!ownerUrl || !appUrl)("network_config (live database)", () => {
  let conn: ReturnType<typeof createDb>;
  const clean = () => conn.db.delete(networkConfig).where(like(networkConfig.source, `${PREFIX}%`));

  beforeAll(async () => {
    await migrateDatabase(ownerUrl ?? "");
    conn = createDb(appUrl ?? "");
    await clean();
  });
  afterAll(async () => {
    await clean();
    await conn.close();
  });

  it("stores a read and returns it exactly, with data and the payment transaction", async () => {
    const source = `${PREFIX}mainnet:0.0.121`;
    expect(await latestNetworkConfig(conn.db, source)).toBeNull();
    const rec = {
      readAt: new Date("2026-12-06T00:30:00Z"),
      source,
      settings: SETTINGS,
      data: { "staking.perHbarRewardRate": "0102" },
      paymentTx: "0.0.9999-1796517000-000000001",
      sha256: SHA_A,
    };
    const r = await recordNetworkConfig(conn.db, rec);
    expect(r.status).toBe("inserted");
    expect(await latestNetworkConfig(conn.db, source)).toEqual({ id: r.id, ...rec });
  });

  it("writes nothing when the file is unchanged, and a new row when it changes", async () => {
    const source = `${PREFIX}history`;
    const first = await recordNetworkConfig(conn.db, {
      readAt: new Date("2026-12-06T01:00:00Z"),
      source,
      settings: SETTINGS,
      sha256: SHA_A,
    });
    const again = await recordNetworkConfig(conn.db, {
      readAt: new Date("2026-12-07T01:00:00Z"),
      source,
      settings: SETTINGS,
      sha256: SHA_A,
    });
    expect(again).toEqual({ id: first.id, status: "unchanged" });
    const changed = { ...SETTINGS, "staking.perHbarRewardRate": "5000" };
    const second = await recordNetworkConfig(conn.db, {
      readAt: new Date("2026-12-08T01:00:00Z"),
      source,
      settings: changed,
      sha256: SHA_B,
    });
    expect(second.status).toBe("inserted");
    expect(second.id).not.toBe(first.id);
    const latest = await latestNetworkConfig(conn.db, source);
    expect(latest).toEqual({
      id: second.id,
      readAt: new Date("2026-12-08T01:00:00Z"),
      source,
      settings: changed,
      sha256: SHA_B,
    });
    const rows = await conn.db.select().from(networkConfig).where(like(networkConfig.source, source));
    expect(rows).toHaveLength(2);
  });

  it("keeps a separate history per source", async () => {
    const r = await recordNetworkConfig(conn.db, {
      readAt: new Date("2026-12-06T02:00:00Z"),
      source: `${PREFIX}testnet:0.0.121`,
      settings: {},
      sha256: SHA_A,
    });
    expect(r.status).toBe("inserted");
    expect((await latestNetworkConfig(conn.db, `${PREFIX}testnet:0.0.121`))?.settings).toEqual({});
  });
});
