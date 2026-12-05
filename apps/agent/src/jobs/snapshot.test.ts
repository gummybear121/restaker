import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { Mirror, nodeStakeUpdatePath } from "@restaker/hedera";
import {
  periodRoutes,
  startReplayServer,
  type ReplayServer,
} from "../../../../packages/hedera/test/replay-server.ts";
import { FileArchive } from "../archive/file-archive.ts";
import { PeriodNotOpenError, runSnapshotJob } from "./snapshot.ts";

let server: ReplayServer;
let dir: string;
beforeAll(async () => {
  const routes = periodRoutes(20792);
  // What the mirror answers before it has ingested the next period's record: an empty page.
  routes.set(nodeStakeUpdatePath(20793), '{"transactions":[],"links":{"next":null}}');
  server = await startReplayServer(routes);
});
afterAll(() => server.close());
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "restaker-job-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const deps = () => ({
  mirror: new Mirror([{ name: "replay", baseUrl: server.baseUrl }], {
    retry: { sleep: async () => undefined },
  }),
  archive: new FileArchive(dir),
});

describe("runSnapshotJob on replayed mainnet period 20792", () => {
  it("archives the snapshot with its attachments and summarises it", async () => {
    const d = deps();
    const s = await runSnapshotJob(d, { period: 20792 });
    expect(s.status).toBe("written");
    expect(s.date).toBe("2026-12-05");
    expect(s.nodeStakeUpdate).toBe("1796428800.095096768");
    expect(s.previousRate).toBe("4967");
    expect(s.previousRewardedStakeHbar).toBe("8962540421");
    expect(s.liveRewardedStakeHbar).toBe("8602426730");
    expect(s.overCap.map((n) => n.accountId)).toEqual([
      "0.0.3",
      "0.0.4",
      "0.0.8",
      "0.0.15",
      "0.0.23",
      "0.0.34",
    ]);
    expect(s.paidBelowR.find((n) => n.accountId === "0.0.23")?.rate).toBe("2401");

    const m = d.archive.manifest(20792);
    expect(m.files.map((f) => `${f.role}:${f.file}`)).toEqual([
      "snapshot:network-stake.json",
      "snapshot:network-nodes-1.json",
      "snapshot:network-nodes-2.json",
      "attachment:nodestakeupdate.json",
      "attachment:account-0.0.800.json",
    ]);
    expect(d.archive.verify(20792)).toEqual([]);
  });

  it("archives the exact fixture bytes (same sha256 as the golden corpus)", async () => {
    const d = deps();
    await runSnapshotJob(d, { period: 20792 });
    const fixtureManifest = JSON.parse(
      readFileSync(
        join(import.meta.dirname, "../../../../packages/core/test/fixtures/mainnet/pd-20792/manifest.json"),
        "utf8",
      ),
    ) as { files: { file: string; sha256: string }[] };
    for (const f of d.archive.manifest(20792).files) {
      expect(f.sha256).toBe(fixtureManifest.files.find((x) => x.file === f.file)?.sha256);
    }
  });

  it("is idempotent per period", async () => {
    const d = deps();
    await runSnapshotJob(d, { period: 20792 });
    expect((await runSnapshotJob(d, { period: 20792 })).status).toBe("unchanged");
  });

  it("refuses to run before the period has opened", async () => {
    await expect(runSnapshotJob(deps(), { period: 20793 })).rejects.toBeInstanceOf(PeriodNotOpenError);
  });
});
