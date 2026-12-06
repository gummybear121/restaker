import { generateKeyPairSync } from "node:crypto";
import { appendFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { parseMirrorJson, stringifyMirrorJson } from "@restaker/core";
import { costs, createDb } from "@restaker/db";
import {
  Mirror,
  nodeStakeUpdatePath,
  sha256Hex,
  snapshotDigest,
  type ArchivedFile,
  type KmsLike,
} from "@restaker/hedera";
import { like } from "drizzle-orm";
import { migrateDatabase } from "../../../../packages/db/src/migrate.ts";
import {
  periodRoutes,
  startReplayServer,
  type ReplayServer,
} from "../../../../packages/hedera/test/replay-server.ts";
import { FileArchive } from "../archive/file-archive.ts";
import {
  averageDailySpend,
  DEFAULT_HEALTH_THRESHOLDS,
  LATEST_TX_PATH,
  runHealth,
  runwayCheck,
  type HealthCheck,
} from "./health.ts";
import { runSnapshotJob } from "./snapshot.ts";

// Real mainnet snapshot files of period 20792, written into a test archive under a chosen period label,
// optionally edited the way a later day's archive (or a changed network) would differ.
const FIXTURE = join(import.meta.dirname, "../../../../packages/core/test/fixtures/mainnet/pd-20792");
const SNAPSHOT_FILES = ["network-stake.json", "network-nodes-1.json", "network-nodes-2.json"];
function archiveFixture(archive: FileArchive, period: number, edit?: (name: string, text: string) => string) {
  const files: ArchivedFile[] = SNAPSHOT_FILES.map((name) => {
    const raw = readFileSync(join(FIXTURE, name), "utf8");
    const text = edit ? edit(name, raw) : raw;
    return { name, url: name, source: "fixture", fetchedAt: "t", sha256: sha256Hex(text), text };
  });
  archive.writeSnapshot(period, snapshotDigest(files), files);
}

/** Edits the node entries of a /network/nodes page losslessly (bigints stay exact). */
function editNodes(text: string, edit: (nodes: Record<string, unknown>[]) => Record<string, unknown>[]) {
  const page = parseMirrorJson(text) as { nodes: Record<string, unknown>[] };
  return stringifyMirrorJson({ ...page, nodes: edit(page.nodes) });
}
const nodeId = (n: Record<string, unknown>) => Number(n["node_id"]);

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
      "mirror-errors": "skipped",
      "outbox-backlog": "skipped",
      kms: "skipped",
      "agent-balance": "skipped",
      "agent-runway": "skipped",
      "formula-drift": "ok",
      "node-events": "skipped",
      "reserve-0.0.800": "ok",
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

  it("skips KMS for roles signing with testnet env keys and says which signer is in use", async () => {
    const ed = generateKeyPairSync("ed25519").publicKey.export({ type: "spki", format: "der" });
    let probed = 0;
    const client: KmsLike = {
      getPublicKey: async () => {
        probed++;
        return { PublicKey: ed };
      },
      sign: async () => ({ Signature: new Uint8Array(64) }),
    };
    const at = new Date("2026-12-05T00:00:30Z");
    const base = { mirror: mirror(), archive: new FileArchive(dir) };
    const local = [
      "operator: AGENT_OPERATOR_PRIVATE_KEY (ed25519, testnet only)",
      "ledger: AGENT_LEDGER_PRIVATE_KEY (ecdsa-secp256k1, testnet only)",
    ];
    const only = (await runHealth({ ...base, localSigners: local }, at)).find((c) => c.name === "kms");
    expect(only).toEqual({
      name: "kms",
      status: "skipped",
      detail: `no KMS keys configured; signing with env keys, not KMS: ${local.join(", ")}`,
    });

    const mixed = await runHealth(
      { ...base, kms: { client, keyIds: ["alias/ledger"] }, localSigners: [local[0] ?? ""] },
      at,
    );
    expect(mixed.find((c) => c.name === "kms")).toEqual({
      name: "kms",
      status: "ok",
      detail: `alias/ledger: ed25519; signing with env keys, not KMS: ${local[0] ?? ""}`,
    });
    expect(probed).toBe(1);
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

const AT = new Date("2026-12-05T00:00:30Z");
const check = async (deps: Parameters<typeof runHealth>[0], name: string, t = DEFAULT_HEALTH_THRESHOLDS) => {
  const c = (await runHealth(deps, AT, t)).find((x) => x.name === name);
  if (!c) throw new Error(`no ${name} check`);
  return c;
};

describe("formula-drift", () => {
  it("is skipped on an empty archive", async () => {
    const c = await check({ mirror: mirror(), archive: new FileArchive(dir) }, "formula-drift");
    expect(c.status).toBe("skipped");
  });

  it("reproduces the real published R(20791) = 4967 and waits for a second day for golden rates", async () => {
    const archive = new FileArchive(dir);
    archiveFixture(archive, 20792);
    const c = await check({ mirror: mirror(), archive }, "formula-drift");
    expect(c).toEqual({
      name: "formula-drift",
      status: "ok",
      detail: "R(20791) published 4967, computed 4967–4967; golden needs period 20791",
    });
  });

  it("alerts when the published R is not what the engine computes", async () => {
    // A network that paid 4968 on the same T (8962540421 HBAR): max_total_reward = T × 4968.
    const archive = new FileArchive(dir);
    archiveFixture(archive, 20792, (name, text) =>
      name === "network-stake.json"
        ? text
            .replace('"max_staking_reward_rate_per_hbar":4967', '"max_staking_reward_rate_per_hbar":4968')
            .replaceAll("44516938271107", "44525900811528")
        : text,
    );
    const c = await check({ mirror: mirror(), archive }, "formula-drift");
    expect(c.status).toBe("alert");
    expect(c.detail).toBe(
      "published R(20791) 4968 is outside the recomputed 4967–4967: freeze proposals and re-run V9",
    );
  });

  it("alerts with the node ids when node rates do not follow nodeRate(R, yesterday's stake)", async () => {
    // The real day archived as both D and D+1: rates published on 20792 were set by the stake of
    // 20791, so the five nodes over their cap whose stake moved overnight do not match.
    const archive = new FileArchive(dir);
    archiveFixture(archive, 20791);
    archiveFixture(archive, 20792);
    const c = await check({ mirror: mirror(), archive }, "formula-drift");
    expect(c).toEqual({
      name: "formula-drift",
      status: "alert",
      detail:
        "golden node rates 20791→20792 differ: 0 (predicted 4926, published 4967), " +
        "1 (predicted 4957, published 4929), 5 (predicted 4412, published 4417), " +
        "12 (predicted 4964, published 4958), 31 (predicted 4842, published 4838): " +
        "freeze proposals and re-run V9",
    });
  });
});

describe("node-events", () => {
  it("is skipped until two consecutive periods are archived", async () => {
    const archive = new FileArchive(dir);
    archiveFixture(archive, 20792);
    const c = await check({ mirror: mirror(), archive }, "node-events");
    expect(c).toEqual({
      name: "node-events",
      status: "skipped",
      detail: "needs period 20791 to diff period 20792",
    });
  });

  it("is quiet when the 31 real nodes are unchanged from yesterday", async () => {
    const archive = new FileArchive(dir);
    archiveFixture(archive, 20791);
    archiveFixture(archive, 20792);
    const c = await check({ mirror: mirror(), archive }, "node-events");
    expect(c.status).toBe("ok");
  });

  it("alerts with the node ids of a node absent today, a new node and an updated node", async () => {
    const archive = new FileArchive(dir);
    archiveFixture(archive, 20791);
    archiveFixture(archive, 20792, (name, text) => {
      if (name === "network-nodes-1.json") {
        return editNodes(text, (nodes) =>
          nodes
            .filter((n) => nodeId(n) !== 5)
            .map((n) => (nodeId(n) === 9 ? { ...n, description: "leaving the council" } : n)),
        );
      }
      if (name === "network-nodes-2.json") {
        return editNodes(text, (nodes) => {
          const last = nodes.at(-1);
          return last ? [...nodes, { ...last, node_id: 99n }] : nodes;
        });
      }
      return text;
    });
    const c = await check({ mirror: mirror(), archive }, "node-events");
    expect(c).toEqual({
      name: "node-events",
      status: "alert",
      detail: "period 20791→20792: deleted or absent: [5]; created: [99]; updated: [9 (description)]",
    });
  });
});

describe("mirror-errors", () => {
  const deps = (mirrorErrors: { requests: number; errors5xx: number; rate429: number }) => ({
    mirror: mirror(),
    archive: new FileArchive(dir),
    mirrorErrors,
  });

  it("is skipped without a counter", async () => {
    const c = await check({ mirror: mirror(), archive: new FileArchive(dir) }, "mirror-errors");
    expect(c.status).toBe("skipped");
  });

  it("does not judge a handful of requests", async () => {
    const c = await check(deps({ requests: 3, errors5xx: 3, rate429: 0 }), "mirror-errors");
    expect(c.status).toBe("ok");
  });

  it("alerts above the 5xx and 429 limits, not at them", async () => {
    expect((await check(deps({ requests: 100, errors5xx: 2, rate429: 5 }), "mirror-errors")).status).toBe(
      "ok",
    );
    const c5 = await check(deps({ requests: 100, errors5xx: 3, rate429: 0 }), "mirror-errors");
    expect(c5).toEqual({
      name: "mirror-errors",
      status: "alert",
      detail: "100 request(s): 5xx 3.00% (limit 2.00%), 429 0.00% (limit 5.00%)",
    });
    const c429 = await check(deps({ requests: 100, errors5xx: 0, rate429: 6 }), "mirror-errors");
    expect(c429.status).toBe("alert");
    const loose = { ...DEFAULT_HEALTH_THRESHOLDS, mirror429Rate: 0.1 };
    expect(
      (await check(deps({ requests: 100, errors5xx: 0, rate429: 6 }), "mirror-errors", loose)).status,
    ).toBe("ok");
  });
});

describe("agent-runway", () => {
  // The real 0.0.800 balance of period 20792 stands in for the agent's: 11897838961357329 tinybar.
  const balance = 11_897_838_961_357_329n;

  it("passes at exactly 14 days of spend and alerts one tinybar below", () => {
    const daily = balance / 14n;
    expect(runwayCheck(daily * 14n, daily, DEFAULT_HEALTH_THRESHOLDS).status).toBe("ok");
    expect(runwayCheck(daily * 14n - 1n, daily, DEFAULT_HEALTH_THRESHOLDS)).toEqual({
      status: "alert",
      detail: `${daily * 14n - 1n} tinybar lasts 13 day(s) at ${daily} tinybar/day (7-day average); need 14`,
    });
  });

  it("is ok with no recorded spend", () => {
    expect(runwayCheck(balance, 0n, DEFAULT_HEALTH_THRESHOLDS).status).toBe("ok");
  });

  it("is skipped without a database, while the 50 HBAR floor check still runs", async () => {
    const deps = { mirror: mirror(), archive: new FileArchive(dir), agentAccountId: "0.0.800" };
    const checks = await runHealth(deps, AT);
    expect(status(checks)["agent-runway"]).toBe("skipped");
    expect(status(checks)["agent-balance"]).toBe("ok");
  });
});

const ownerUrl = process.env["TEST_MIGRATION_DATABASE_URL"];
const appUrl = process.env["TEST_DATABASE_URL"];
const PD = 99979; // a period no real data uses

describe.skipIf(!ownerUrl || !appUrl)("agent-runway on the costs table (live database)", () => {
  let conn: ReturnType<typeof createDb>;
  const clean = () => conn.db.delete(costs).where(like(costs.id, "test-health-%"));
  beforeAll(async () => {
    await migrateDatabase(ownerUrl ?? "");
    conn = createDb(appUrl ?? "");
    await clean();
    // 7 days before PD: 6 HCS fees and one hedera fee in the window, one outside it, one in USD.
    await conn.db.insert(costs).values([
      ...[1, 2, 3, 4, 5, 6].map((d) => ({
        id: `test-health-hcs-${d}`,
        kind: "hcs" as const,
        amount: 1_000_000n,
        currency: "tinybar" as const,
        txId: null,
        pd: PD - d,
      })),
      { id: "test-health-fee", kind: "hedera_fee", amount: 1_000_000n, currency: "tinybar", pd: PD - 7 },
      { id: "test-health-old", kind: "hcs", amount: 99_000_000n, currency: "tinybar", pd: PD - 8 },
      {
        id: "test-health-usd",
        kind: "infra_offchain",
        amount: 99_000_000n,
        currency: "usd_micros",
        pd: PD - 1,
      },
      { id: "test-health-today", kind: "hcs", amount: 99_000_000n, currency: "tinybar", pd: PD },
    ]);
  });
  afterAll(async () => {
    await clean();
    await conn.close();
  });

  it("averages tinybar costs over the 7 finished periods before today", async () => {
    expect(await averageDailySpend(conn.db, PD, 7)).toBe(1_000_000n);
  });

  it("compares the real 0.0.800 balance with 14 days of that spend", async () => {
    const deps = { mirror: mirror(), archive: new FileArchive(dir), db: conn.db, agentAccountId: "0.0.800" };
    const at = new Date(PD * 86_400_000 + 30_000);
    const runway = (t = DEFAULT_HEALTH_THRESHOLDS) =>
      runHealth(deps, at, t).then((cs) => cs.find((c) => c.name === "agent-runway"));
    expect(await runway()).toEqual({
      name: "agent-runway",
      status: "ok",
      detail:
        "0.0.800: 11897838961357329 tinybar lasts 11897838961 day(s) at 1000000 tinybar/day " +
        "(7-day average); need 14",
    });
    const long = { ...DEFAULT_HEALTH_THRESHOLDS, runwayDays: 20_000_000_000 };
    expect((await runway(long))?.status).toBe("alert");
  });
});
