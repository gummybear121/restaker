import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { migrateDatabase } from "../src/migrate.ts";
import { auditLog, networkSnapshots, periods } from "../src/schema.ts";

/**
 * Runs against a real Postgres (compose.yaml locally, a service container in CI):
 *   TEST_MIGRATION_DATABASE_URL  owner role, applies migrations and grants
 *   TEST_DATABASE_URL            application role restaker_app
 * Skipped when they are not set.
 */
const ownerUrl = process.env["TEST_MIGRATION_DATABASE_URL"];
const appUrl = process.env["TEST_DATABASE_URL"];
const PD = 99_999; // far from any real period

describe.skipIf(!ownerUrl || !appUrl)("Postgres schema (live database)", () => {
  let pool: pg.Pool;
  let db: ReturnType<typeof drizzle>;

  beforeAll(async () => {
    await migrateDatabase(ownerUrl ?? "");
    pool = new pg.Pool({ connectionString: appUrl, max: 2 });
    db = drizzle(pool);
    await db.delete(networkSnapshots).where(eq(networkSnapshots.pd, PD));
    await db.delete(periods).where(eq(periods.pd, PD));
  });
  afterAll(async () => {
    await db.delete(networkSnapshots).where(eq(networkSnapshots.pd, PD));
    await db.delete(periods).where(eq(periods.pd, PD));
    await pool.end();
  });

  it("migrations are idempotent", async () => {
    await expect(migrateDatabase(ownerUrl ?? "")).resolves.toBeUndefined();
  });

  it("round-trips amounts above 2^53 exactly (real 0.0.800 figures from period 20792)", async () => {
    await db.insert(periods).values({ pd: PD, fromTs: "1796428800.000000000", detectedAt: new Date() });
    await db.insert(networkSnapshots).values({
      pd: PD,
      raw: { note: "test" },
      sha256: "0".repeat(64),
      R: 4967n,
      maxTotalReward: 4967n * 8_962_540_421n,
      unreserved: 9_791_158_348_215_106n,
      b: "1",
      digest: "1".repeat(64),
    });
    const [row] = await db.select().from(networkSnapshots).where(eq(networkSnapshots.pd, PD));
    expect(row?.unreserved).toBe(9_791_158_348_215_106n);
    expect(row?.maxTotalReward).toBe(44_516_938_271_107n);
    expect(row?.R).toBe(4967n);
  });

  it("keeps audit_log append-only for the application role", async () => {
    const [entry] = await db
      .insert(auditLog)
      .values({ actor: "test", entity: "test", entityId: "1", action: "insert" })
      .returning({ id: auditLog.id });
    expect(entry?.id).toBeTypeOf("bigint");
    const id = entry?.id ?? 0n;
    await expect(
      db.update(auditLog).set({ action: "tampered" }).where(eq(auditLog.id, id)),
    ).rejects.toThrow();
    await expect(db.delete(auditLog).where(eq(auditLog.id, id))).rejects.toThrow();
    await expect(pool.query("TRUNCATE audit_log")).rejects.toThrow();
  });
});
