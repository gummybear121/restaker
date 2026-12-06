import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HolderAlert, HolderAlertState } from "@restaker/core";
import { parseMirrorJson, stringifyMirrorJson } from "@restaker/core";
import type { HolderAlertClient } from "@restaker/db";
import { clients, createDb, holderAlertRecords, holderAlertsFor, holderAlertState } from "@restaker/db";
import {
  accountPath,
  fetchAccount,
  Mirror,
  sha256Hex,
  snapshotDigest,
  type ArchivedFile,
} from "@restaker/hedera";
import { like } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { migrateDatabase } from "../../../../packages/db/src/migrate.ts";
import { FileArchive } from "../archive/file-archive.ts";
import type { HolderAlertsStore } from "./holder-alerts.ts";
import { dbHolderAlertDeps, formatHolderAlertsSummary, runHolderAlerts } from "./holder-alerts.ts";

// Real mainnet files of period 20792 (packages/core/test/fixtures/mainnet/pd-20792): the snapshot, and
// accounts 0.0.10223690 (1,074,882 HBAR staked to node_id 27, which the 20792 snapshot no longer
// lists), 0.0.10928850 (on node_id 20, over cap) and 0.0.800 (not node-staked).
const FIXTURE = join(import.meta.dirname, "../../../../packages/core/test/fixtures/mainnet/pd-20792");
const read = (name: string) => readFileSync(join(FIXTURE, name), "utf8");
const SNAPSHOT_FILES = ["network-stake.json", "network-nodes-1.json", "network-nodes-2.json"];
const PD = 20792;
const REMOVED = "0.0.10223690";
const WHALE = "0.0.10928850";
const TREASURY = "0.0.800";

/** Writes the snapshot files into the archive under `period`, optionally edited. */
function archiveFixture(archive: FileArchive, period: number, edit?: (name: string, text: string) => string) {
  const files: ArchivedFile[] = SNAPSHOT_FILES.map((name) => {
    const raw = read(name);
    const text = edit ? edit(name, raw) : raw;
    return { name, url: name, source: "fixture", fetchedAt: "t", sha256: sha256Hex(text), text };
  });
  archive.writeSnapshot(period, snapshotDigest(files), files);
}

/**
 * Derived previous day (20791): the real files with the staking period moved back one day and, on the
 * first nodes page, a node_id 27 (node_id 26's entry, account 0.0.30): the node 0.0.10223690 was on.
 */
function previousDay(name: string, text: string): string {
  const moved = text.replaceAll(
    '"staking_period":{"from":"1796428800.000000000","to":"1796515200.000000000"}',
    '"staking_period":{"from":"1796342400.000000000","to":"1796428800.000000000"}',
  );
  if (name !== "network-nodes-1.json") return moved;
  const page = parseMirrorJson(moved) as { nodes: Record<string, unknown>[] };
  const n26 = page.nodes.find((n) => n["node_id"] === 26n);
  if (!n26) throw new Error("node_id 26 not in the fixture");
  const n27 = { ...n26, node_id: 27n, node_account_id: "0.0.30" };
  const nodes = [...page.nodes, n27].sort((a, b) => Number(a["node_id"]) - Number(b["node_id"]));
  return stringifyMirrorJson({ ...page, nodes });
}

/** A Mirror replaying the real account bodies (optionally relabelled to a test account); else 404. */
function accountMirror(accounts: Record<string, string>): { mirror: Mirror; log: string[] } {
  const routes = new Map<string, string>();
  for (const [id, realId] of Object.entries(accounts))
    routes.set(accountPath(id), read(`account-${realId}.json`).replaceAll(`"${realId}"`, `"${id}"`));
  const log: string[] = [];
  const fetchFn = (input: string | URL | Request) => {
    const u = new URL(String(input));
    const key = `${u.pathname}${u.search}`;
    log.push(key);
    const body = routes.get(key);
    return Promise.resolve(
      body === undefined
        ? new Response('{"_status":{"messages":[{"message":"Not found"}]}}', { status: 404 })
        : new Response(body),
    );
  };
  const mirror = new Mirror([{ name: "replay", baseUrl: "http://mirror.test" }], {
    fetch: fetchFn as typeof fetch,
    retry: { maxAttempts: 1 },
  });
  return { mirror, log };
}

/** In-memory store with the database store's semantics (one alert per account, kind and period). */
function memoryStore(list: HolderAlertClient[]) {
  const states = new Map<string, HolderAlertState>();
  const alerts: HolderAlert[] = [];
  const store: HolderAlertsStore = {
    clients: () => Promise.resolve(list.filter((c) => c.status !== "offboarded")),
    getState: (id) => Promise.resolve(states.get(id)),
    storeRun: ({ accountId, state, alerts: raised }) => {
      const stored = raised.filter(
        (a) => !alerts.some((x) => x.accountId === a.accountId && x.kind === a.kind && x.period === a.period),
      );
      alerts.push(...stored);
      const before = states.get(accountId);
      const stateSaved = !before || before.period <= state.period;
      if (stateSaved) states.set(accountId, structuredClone(state));
      return Promise.resolve({ stored: stored.map((a) => ({ kind: a.kind })), stateSaved });
    },
  };
  return { store, states, alerts };
}

const client = (accountId: string, over: Partial<HolderAlertClient> = {}): HolderAlertClient => ({
  accountId,
  tier: "free",
  status: "active",
  ...over,
});

const NOW = new Date("2026-12-05T00:10:00Z");
let dir: string;
let archive: FileArchive;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "restaker-holder-alerts-"));
  archive = new FileArchive(dir);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("runHolderAlerts (real pd-20792 data)", () => {
  it("raises node-removed for 0.0.10223690 on node_id 27; a second run on the period stores nothing", async () => {
    archiveFixture(archive, PD - 1, previousDay);
    archiveFixture(archive, PD);
    const m = memoryStore([
      client(REMOVED, { tier: "paid" }),
      client(WHALE),
      client(TREASURY),
      client("0.0.12"), // the mirror has no such account
      client("0.0.13", { status: "offboarded" }),
    ]);
    const { mirror } = accountMirror({ [REMOVED]: REMOVED, [WHALE]: WHALE, [TREASURY]: TREASURY });
    const deps = {
      store: m.store,
      archive,
      fetchAccount: async (id: string) => (await fetchAccount(mirror, id)).account,
    };

    const first = await runHolderAlerts(deps, { now: NOW });
    expect(first).toMatchObject({
      period: PD,
      status: "ok",
      clients: 4,
      checked: 3,
      raised: 1,
      stored: 1,
      byKind: { "node-removed": 1 },
      bySeverity: { critical: 1 },
      skipped: [],
    });
    expect(first.errors.map((e) => e.accountId)).toEqual(["0.0.12"]);
    expect(first.errors[0]?.error).toMatch(/404/);
    expect(m.alerts.map((a) => a.id)).toEqual([`node-removed:${REMOVED}:${PD}`]);
    expect(m.alerts[0]?.facts).toMatchObject({
      nodeId: 27,
      nodeAccountId: "0.0.30",
      lastSeenPeriod: PD - 1,
      stakeHbar: 1_074_882n,
      networkRate: 4967n,
      dailyLoss: 1_074_882n * 4967n,
      pendingRewardForfeited: 37_031_702_284n,
    });
    // State: the removed node, the over-cap node (persisting: no alert), nothing tracked for 0.0.800.
    expect(m.states.get(REMOVED)).toMatchObject({
      period: PD,
      nodeId: 27,
      node: "removed",
      lastAlerted: { "node-removed": PD },
    });
    expect(m.states.get(WHALE)).toMatchObject({ period: PD, nodeId: 20, node: "over-cap" });
    expect(m.states.get(TREASURY)).toMatchObject({ period: PD, nodeId: null });

    const again = await runHolderAlerts(deps, { period: PD, now: NOW });
    expect(again).toMatchObject({ checked: 3, raised: 0, stored: 0, byKind: {}, bySeverity: {} });
    expect(m.alerts).toHaveLength(1);
    expect(formatHolderAlertsSummary(first)).toContain("node-removed: 1");
  });

  it("skips a holder whose state is for a later period, and the run when a period is not archived", async () => {
    archiveFixture(archive, PD - 1, previousDay);
    archiveFixture(archive, PD);
    const m = memoryStore([client(REMOVED)]);
    m.states.set(REMOVED, {
      accountId: REMOVED,
      period: PD + 1,
      nodeId: 27,
      node: "removed",
      stale: null,
      lastAlerted: {},
    });
    const { mirror, log } = accountMirror({ [REMOVED]: REMOVED });
    const deps = {
      store: m.store,
      archive,
      fetchAccount: async (id: string) => (await fetchAccount(mirror, id)).account,
    };
    const r = await runHolderAlerts(deps, { period: PD, now: NOW });
    expect(r.skipped).toEqual([
      { accountId: REMOVED, reason: `alert state is for period ${PD + 1}, after ${PD}` },
    ]);
    expect(log).toEqual([]);

    const missing = await runHolderAlerts(deps, { period: PD + 1, now: NOW });
    expect(missing).toMatchObject({
      status: "skipped",
      detail: `period ${PD + 1} is not archived`,
      checked: 0,
    });
    const noPrevious = await runHolderAlerts(deps, { period: PD - 1, now: NOW });
    expect(noPrevious).toMatchObject({ status: "skipped", detail: `period ${PD - 2} is not archived` });
  });

  it("with no stored state, a node already gone in both snapshots is not news", async () => {
    archiveFixture(archive, PD - 1, (_, t) =>
      t.replaceAll(
        '"staking_period":{"from":"1796428800.000000000","to":"1796515200.000000000"}',
        '"staking_period":{"from":"1796342400.000000000","to":"1796428800.000000000"}',
      ),
    );
    archiveFixture(archive, PD);
    const m = memoryStore([client(REMOVED)]);
    const { mirror } = accountMirror({ [REMOVED]: REMOVED });
    const r = await runHolderAlerts(
      { store: m.store, archive, fetchAccount: async (id) => (await fetchAccount(mirror, id)).account },
      { now: NOW },
    );
    expect(r).toMatchObject({ checked: 1, raised: 0, stored: 0 });
    expect(m.states.get(REMOVED)).toMatchObject({ node: "removed" });
  });
});

const ownerUrl = process.env["TEST_MIGRATION_DATABASE_URL"];
const appUrl = process.env["TEST_DATABASE_URL"];

describe.skipIf(!ownerUrl || !appUrl)("runHolderAlerts on the database", () => {
  /** Test-only holders 0.0.9993010x, given real account bodies. */
  const ACC = "0.0.9993010";
  const holder = `${ACC}1`;
  const whale = `${ACC}2`;
  const gone = `${ACC}3`;
  let conn: ReturnType<typeof createDb>;
  const clean = async () => {
    await conn.db.delete(holderAlertRecords).where(like(holderAlertRecords.accountId, `${ACC}%`));
    await conn.db.delete(holderAlertState).where(like(holderAlertState.accountId, `${ACC}%`));
    await conn.db.delete(clients).where(like(clients.accountId, `${ACC}%`));
  };

  beforeAll(async () => {
    await migrateDatabase(ownerUrl ?? "");
    conn = createDb(appUrl ?? "");
    await clean();
    await conn.db.insert(clients).values([
      { accountId: holder, tier: "free", walletKind: "hashpack", status: "paused" },
      { accountId: whale, tier: "paid", walletKind: "hashpack", status: "active" },
      { accountId: gone, tier: "paid", walletKind: "hashpack", status: "offboarded" },
    ]);
  });
  afterAll(async () => {
    await clean();
    await conn.close();
  });

  it("stores the node-removed alert and the state once; offboarded clients are not read", async () => {
    archiveFixture(archive, PD - 1, previousDay);
    archiveFixture(archive, PD);
    const { mirror, log } = accountMirror({ [holder]: REMOVED, [whale]: WHALE, [gone]: REMOVED });
    const deps = dbHolderAlertDeps(conn.db, mirror, archive);
    const first = await runHolderAlerts(deps, { period: PD, now: NOW });
    // Other clients in a shared database may be listed (and fail on the replay mirror): only ours count.
    expect(first.errors.filter((e) => e.accountId.startsWith(ACC))).toEqual([]);
    expect(log).not.toContain(accountPath(gone));
    const stored = await holderAlertsFor<HolderAlert>(conn.db, holder);
    expect(stored.map((a) => [a.kind, a.severity, a.pd])).toEqual([["node-removed", "critical", PD]]);
    expect(stored[0]?.payload).toMatchObject({
      id: `node-removed:${holder}:${PD}`,
      facts: { nodeId: 27, stakeHbar: 1_074_882n, pendingRewardForfeited: 37_031_702_284n },
    });
    expect(await holderAlertsFor(conn.db, whale)).toEqual([]);
    const state = await deps.store.getState(holder);
    expect(state).toMatchObject({ accountId: holder, period: PD, nodeId: 27, node: "removed" });
    expect(await deps.store.getState(whale)).toMatchObject({ period: PD, node: "over-cap" });

    const again = await runHolderAlerts(deps, { period: PD, now: NOW });
    expect(again.errors.filter((e) => e.accountId.startsWith(ACC))).toEqual([]);
    expect(await holderAlertsFor(conn.db, holder)).toHaveLength(1);
    expect(again.byKind).toEqual({});
  });
});
