import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { accountScans, accountScanSegments, createDb, scanSegmentLosses } from "@restaker/db";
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
import { runAccountCrawl, StaleSnapshotError } from "./crawl-accounts.ts";
import { runSnapshotJob } from "./snapshot.ts";

const FX = join(import.meta.dirname, "../../../../packages/core/test/fixtures/mainnet/pd-20792");
const P1 = "/api/v1/accounts?account.balance=gte:1000000000000&limit=5&order=asc";
const P2 = `${P1}&account.id=gt:0.0.7`;
const NOW = new Date("2026-12-05T02:00:00Z"); // period 20792
const fx = (name: string) => readFileSync(join(FX, name), "utf8");

let server: ReplayServer;
let dir: string;
let archive: FileArchive;
beforeAll(async () => {
  const routes = periodRoutes(20792);
  // Make the real page 2 the last one, so the two recorded pages are a whole crawl
  routes.set(P2, fx("crawl-10k-page2.json").replace(/"next":\s*"[^"]*"/, '"next":null'));
  server = await startReplayServer(routes);
});
afterAll(() => server.close());
beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "restaker-crawl-"));
  archive = new FileArchive(dir);
  await runSnapshotJob({ mirror: mirror(), archive }, { period: 20792 });
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const mirror = () =>
  new Mirror([{ name: "replay", baseUrl: server.baseUrl }], { retry: { sleep: async () => undefined } });
const fast = { limit: 5, minIntervalMs: 0, now: NOW };

describe("runAccountCrawl (replayed mainnet pages, period 20792)", () => {
  it("classifies every crawled account against today's archived snapshot", async () => {
    const pages: number[] = [];
    const r = await runAccountCrawl({ mirror: mirror(), archive }, { ...fast, onPage: (p) => pages.push(p) });
    expect(r).toMatchObject({ period: 20792, pages: 2, complete: true, deleted: 0, stored: 0 });
    expect(r.scanId).toBe(BigInt(NOW.getTime() / 1000));
    expect(pages).toEqual([1, 2]);
    expect(r.summary.accounts).toBe(10);
    expect(r.summary.segments["not-node-staked"].accounts).toBe(10);
    expect(r.summary.removedNodes).toEqual([]);
  });

  it("marks a crawl cut short by maxPages as incomplete", async () => {
    const r = await runAccountCrawl({ mirror: mirror(), archive }, { ...fast, maxPages: 1 });
    expect(r).toMatchObject({ pages: 1, complete: false });
    expect(r.summary.accounts).toBe(5);
  });

  it("refuses to classify without today's snapshot", async () => {
    const tomorrow = new Date("2026-12-06T02:00:00Z");
    await expect(runAccountCrawl({ mirror: mirror(), archive }, { ...fast, now: tomorrow })).rejects.toThrow(
      StaleSnapshotError,
    );
  });
});

const ownerUrl = process.env["TEST_MIGRATION_DATABASE_URL"];
const appUrl = process.env["TEST_DATABASE_URL"];

describe.skipIf(!ownerUrl || !appUrl)("runAccountCrawl storage (live database)", () => {
  let conn: ReturnType<typeof createDb>;
  const scanId = BigInt(NOW.getTime() / 1000);
  const clean = async () => {
    await conn.db.delete(accountScans).where(eq(accountScans.scanId, scanId));
    await conn.db.delete(accountScanSegments).where(eq(accountScanSegments.scanId, scanId));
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

  it("stores a complete crawl and never a partial one", async () => {
    const partial = await runAccountCrawl(
      { mirror: mirror(), archive, db: conn.db },
      { ...fast, maxPages: 1 },
    );
    expect(partial.stored).toBe(0);
    expect(await scanSegmentLosses(conn.db, scanId)).toBeUndefined();
    const whole = await runAccountCrawl({ mirror: mirror(), archive, db: conn.db }, fast);
    expect(whole.stored).toBe(10);
    const rows = await conn.db.select().from(accountScans).where(eq(accountScans.scanId, scanId));
    expect(rows.map((r) => r.accountId).sort()).toEqual(
      ["0.0.2", "0.0.3", "0.0.4", "0.0.6", "0.0.7", "0.0.8", "0.0.9", "0.0.10", "0.0.11", "0.0.12"].sort(),
    );
    expect(rows.every((r) => r.segment === "not-node-staked" && r.balance >= 1_000_000_000_000n)).toBe(true);
    // The loss per segment is stored with the rows: every segment, none of these accounts losing anything
    const losses = await scanSegmentLosses(conn.db, scanId);
    expect(losses?.size).toBe(7);
    expect([...(losses?.values() ?? [])].every((v) => v === 0n)).toBe(true);
  });
});
