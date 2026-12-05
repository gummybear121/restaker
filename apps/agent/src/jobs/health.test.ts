import { generateKeyPairSync } from "node:crypto";
import { appendFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { Mirror, nodeStakeUpdatePath, type KmsLike } from "@restaker/hedera";
import {
  periodRoutes,
  startReplayServer,
  type ReplayServer,
} from "../../../../packages/hedera/test/replay-server.ts";
import { FileArchive } from "../archive/file-archive.ts";
import { DEFAULT_HEALTH_THRESHOLDS, LATEST_TX_PATH, runHealth, type HealthCheck } from "./health.ts";
import { runSnapshotJob } from "./snapshot.ts";

let server: ReplayServer;
let dir: string;
beforeAll(async () => {
  const routes = periodRoutes(20792);
  // The newest transaction is the real NODESTAKEUPDATE at 1796428800.095096768 (00:00:00.095 UTC).
  routes.set(LATEST_TX_PATH, routes.get(nodeStakeUpdatePath(20792)) ?? "");
  server = await startReplayServer(routes);
});
afterAll(() => server.close());
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "restaker-health-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const mirror = () =>
  new Mirror([{ name: "replay", baseUrl: server.baseUrl }], { retry: { sleep: async () => undefined } });
const status = (checks: HealthCheck[]) => Object.fromEntries(checks.map((c) => [c.name, c.status]));

describe("runHealth on replayed mainnet period 20792", () => {
  it("is healthy at 00:00:30 once today is archived; database and agent checks are skipped", async () => {
    const archive = new FileArchive(dir);
    await runSnapshotJob({ mirror: mirror(), archive }, { period: 20792 });
    const checks = await runHealth({ mirror: mirror(), archive }, new Date("2026-12-05T00:00:30Z"));
    expect(status(checks)).toEqual({
      "period-captured": "ok",
      "archive-integrity": "ok",
      "mirror-lag": "ok",
      "outbox-backlog": "skipped",
      kms: "skipped",
      "agent-balance": "skipped",
    });
  });

  it("alerts at 00:10 when today is missing and the mirror is 10 minutes behind", async () => {
    const checks = await runHealth(
      { mirror: mirror(), archive: new FileArchive(dir) },
      new Date("2026-12-05T00:10:00Z"),
    );
    expect(status(checks)["period-captured"]).toBe("alert");
    expect(status(checks)["mirror-lag"]).toBe("alert");
  });

  it("does not alert for a missing period before 00:05 UTC", async () => {
    const checks = await runHealth(
      { mirror: mirror(), archive: new FileArchive(dir) },
      new Date("2026-12-05T00:01:00Z"),
    );
    expect(status(checks)["period-captured"]).toBe("ok");
  });

  it("alerts on a corrupted archive file", async () => {
    const archive = new FileArchive(dir);
    await runSnapshotJob({ mirror: mirror(), archive }, { period: 20792 });
    appendFileSync(join(archive.periodDir(20792), "network-stake.json"), " ");
    const checks = await runHealth({ mirror: mirror(), archive }, new Date("2026-12-05T00:00:30Z"));
    expect(status(checks)["archive-integrity"]).toBe("alert");
  });

  it("checks the agent balance against the threshold (0.0.800 stands in for the agent account)", async () => {
    const deps = { mirror: mirror(), archive: new FileArchive(dir), agentAccountId: "0.0.800" };
    const at = new Date("2026-12-05T00:00:30Z");
    expect(status(await runHealth(deps, at))["agent-balance"]).toBe("ok");
    const strict = { ...DEFAULT_HEALTH_THRESHOLDS, minAgentBalance: 10n ** 18n };
    expect(status(await runHealth(deps, at, strict))["agent-balance"]).toBe("alert");
  });

  it("reports KMS reachable when every configured key returns a usable public key", async () => {
    const ed = generateKeyPairSync("ed25519").publicKey.export({ type: "spki", format: "der" });
    const client: KmsLike = {
      getPublicKey: async () => ({ PublicKey: ed }),
      sign: async () => ({ Signature: new Uint8Array(64) }),
    };
    const at = new Date("2026-12-05T00:00:30Z");
    const deps = {
      mirror: mirror(),
      archive: new FileArchive(dir),
      kms: { client, keyIds: ["alias/a", "alias/b"] },
    };
    const kms = (await runHealth(deps, at)).find((c) => c.name === "kms");
    expect(kms).toEqual({ name: "kms", status: "ok", detail: "alias/a: ed25519, alias/b: ed25519" });

    const down: KmsLike = {
      ...client,
      getPublicKey: async () => Promise.reject(new Error("AccessDeniedException")),
    };
    const r = await runHealth({ ...deps, kms: { client: down, keyIds: ["alias/a"] } }, at);
    expect(status(r)["kms"]).toBe("alert");
  });

  it("turns a failing check into an alert instead of throwing", async () => {
    const dead = new Mirror([{ name: "dead", baseUrl: "http://127.0.0.1:9" }], {
      retry: { sleep: async () => undefined, maxAttempts: 1 },
    });
    const checks = await runHealth(
      { mirror: dead, archive: new FileArchive(dir) },
      new Date("2026-12-05T00:00:30Z"),
    );
    expect(status(checks)["mirror-lag"]).toBe("alert");
    expect(checks.find((c) => c.name === "mirror-lag")?.detail).toMatch(/check failed/);
  });
});
