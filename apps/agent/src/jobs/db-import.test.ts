import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createDb, ledgerOutbox, networkSnapshots, nodeSnapshots, periods } from "@restaker/db";
import { migrateDatabase } from "../../../../packages/db/src/migrate.ts";
import { Mirror } from "@restaker/hedera";
import { eq } from "drizzle-orm";
import {
  periodRoutes,
  startReplayServer,
  type ReplayServer,
} from "../../../../packages/hedera/test/replay-server.ts";
import { FileArchive } from "../archive/file-archive.ts";
import { importArchive, periodRecord } from "./db-import.ts";
import { runSnapshotJob } from "./snapshot.ts";

let server: ReplayServer;
let dir: string;
beforeAll(async () => {
  server = await startReplayServer(periodRoutes(20792));
});
afterAll(() => server.close());
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "restaker-dbimport-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

async function archived(): Promise<FileArchive> {
  const archive = new FileArchive(dir);
  const mirror = new Mirror([{ name: "replay", baseUrl: server.baseUrl }], {
    retry: { sleep: async () => undefined },
  });
  await runSnapshotJob({ mirror, archive }, { period: 20792 });
  return archive;
}

describe("periodRecord on the real archived period 20792", () => {
  it("maps the archive to the Section 4.4 record", async () => {
    const r = periodRecord(await archived(), 20792);
    expect(r.pd).toBe(20792);
    expect(r.fromTs).toBe("1796428800.000000000");
    expect(r.nodestakeupdateTx).toBe("0.0.194305-1796428799-010295687");
    expect(r.digest).toBe("13fbcd6967037a2788443b470091a555396b7950ec769b40fe98e0711a7f6b06");
    expect(r.stake.R).toBe(4967n);
    expect(r.stake.unreserved).toBe(9_791_158_348_215_106n);
    expect(r.stake.b).toBe("1");
    expect(r.nodePages.map((p) => p.page)).toEqual([1, 2]);
    expect(r.nodes).toHaveLength(31);
  });
});

const ownerUrl = process.env["TEST_MIGRATION_DATABASE_URL"];
const appUrl = process.env["TEST_DATABASE_URL"];

describe.skipIf(!ownerUrl || !appUrl)("importArchive (live database)", () => {
  it("imports once and queues the snapshot ledger message, then reports unchanged and duplicate", async () => {
    await migrateDatabase(ownerUrl ?? "");
    const conn = createDb(appUrl ?? "");
    const clean = async () => {
      await conn.db.delete(nodeSnapshots).where(eq(nodeSnapshots.pd, 20792));
      await conn.db.delete(networkSnapshots).where(eq(networkSnapshots.pd, 20792));
      await conn.db.delete(periods).where(eq(periods.pd, 20792));
      await conn.db.delete(ledgerOutbox).where(eq(ledgerOutbox.msgId, "snapshot:20792"));
    };
    try {
      await clean();
      const archive = await archived();
      expect(await importArchive(archive, conn.db)).toEqual([
        { period: 20792, result: "inserted", ledger: "queued" },
      ]);
      expect(await importArchive(archive, conn.db)).toEqual([
        { period: 20792, result: "unchanged", ledger: "duplicate" },
      ]);
      const [row] = await conn.db.select().from(ledgerOutbox).where(eq(ledgerOutbox.msgId, "snapshot:20792"));
      expect(JSON.parse(row?.payload ?? "{}")).toMatchObject({
        t: "snapshot",
        R: "4967",
        sha: "13fbcd6967037a2788443b470091a555396b7950ec769b40fe98e0711a7f6b06",
      });
    } finally {
      await clean();
      await conn.close();
    }
  });
});
