import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { Mirror, sha256Hex, snapshotDigest } from "@restaker/hedera";
import {
  periodRoutes,
  startReplayServer,
  type ReplayServer,
} from "../../../../packages/hedera/test/replay-server.ts";
import { FileArchive } from "../archive/file-archive.ts";
import { M1_ACCOUNT_FILE, M1_STAKE_FILE, runReserveJob } from "./reserve.ts";
import { runSnapshotJob } from "./snapshot.ts";

let server: ReplayServer;
let dir: string;
beforeAll(async () => {
  server = await startReplayServer(periodRoutes(20792));
});
afterAll(() => server.close());
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "restaker-reserve-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const deps = () => ({
  mirror: new Mirror([{ name: "replay", baseUrl: server.baseUrl }], {
    retry: { sleep: async () => undefined },
  }),
  archive: new FileArchive(dir),
});

describe("runReserveJob (M1) on replayed mainnet period 20792", () => {
  it("records the real 0.0.800 balance and reserve split as write-once attachments", async () => {
    const d = deps();
    await runSnapshotJob(d, { period: 20792 });
    const r = await runReserveJob(d, 20792);
    expect(r.balance).toBe(11_897_838_961_357_329n);
    expect(r.unreserved).toBe(9_791_158_348_215_106n);
    expect(r.reserved).toBe(2_123_262_896_979_862n);
    expect(r.status).toEqual({ account: "written", stake: "written" });
    expect(d.archive.verify(20792)).toEqual([]);
    const names = d.archive.manifest(20792).files.map((f) => f.file);
    expect(names).toContain(M1_ACCOUNT_FILE);
    expect(names).toContain(M1_STAKE_FILE);
    expect((await runReserveJob(d, 20792)).status).toEqual({ account: "unchanged", stake: "unchanged" });
  });

  it("refuses a period that is not archived or does not match /network/stake", async () => {
    const d = deps();
    await expect(runReserveJob(d, 20792)).rejects.toThrow(/not archived/);
    // The archive holds period 20793, but the mirror's /network/stake is still for 20792.
    const text = "{}";
    const file = { name: "x.json", url: "x", source: "test", fetchedAt: "t", sha256: sha256Hex(text), text };
    d.archive.writeSnapshot(20793, snapshotDigest([file]), [file]);
    await expect(runReserveJob(d, 20793)).rejects.toThrow(/period 20792, not 20793/);
  });
});
