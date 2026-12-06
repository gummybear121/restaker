import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TERMS_VERSION } from "@restaker/core";
import type {
  Control,
  ControlKey,
  NewProposalRow,
  ProposalCandidateRow,
  ProposalRow,
  WriteProposalsResult,
} from "@restaker/db";
import {
  auditLog,
  clients,
  consents,
  createDb,
  KillSwitchError,
  operatorControls,
  proposals,
  setControl,
} from "@restaker/db";
import { Mirror } from "@restaker/hedera";
import { and, eq, inArray } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { migrateDatabase } from "../../../../packages/db/src/migrate.ts";
import {
  periodRoutes,
  startReplayServer,
  type ReplayServer,
} from "../../../../packages/hedera/test/replay-server.ts";
import { FileArchive } from "../archive/file-archive.ts";
import { StaleSnapshotError } from "./crawl-accounts.ts";
import type { AccountSource, HistorySource, ProposalStore } from "./propose.ts";
import {
  archiveHistory,
  dbProposalStore,
  mirrorAccountSource,
  newProposalId,
  runProposals,
  SigningWindowClosedError,
} from "./propose.ts";
import { runSnapshotJob } from "./snapshot.ts";

// Real mainnet period 20792 (2026-12-05). 0.0.10223690 (1.07M HBAR) stakes to removed node 27;
// 0.0.10928850 (793.8M HBAR) is too large for any node.
const PD = 20792;
const NOW = new Date("2026-12-05T02:00:00Z");
const EXPIRES = new Date("2026-12-05T23:45:00Z");
const REMOVED = "0.0.10223690";
const HUGE = "0.0.10928850";

class MemoryStore implements ProposalStore {
  controls = new Map<ControlKey, Control>();
  clients: ProposalCandidateRow[] = [];
  rows: ProposalRow[] = [];
  leaving: number[] = [];
  writes = 0;

  control(key: ControlKey): Promise<Control> {
    return Promise.resolve(
      this.controls.get(key) ?? { key, enabled: true, reason: null, changedAt: null, changedBy: null },
    );
  }
  candidates() {
    return Promise.resolve(this.clients);
  }
  proposalsOpenOrFor(pd: number) {
    return Promise.resolve(this.rows.filter((r) => r.state === "open" || r.pd === pd));
  }
  leavingNodes() {
    return Promise.resolve(this.leaving);
  }
  writeProposals(rows: readonly NewProposalRow[], now: Date): Promise<WriteProposalsResult> {
    this.writes += 1;
    const out: WriteProposalsResult = { inserted: [], existing: [], expired: [] };
    for (const row of rows) {
      for (const r of this.rows) {
        if (r.accountId === row.accountId && r.state === "open" && r.expiresAt <= now) {
          r.state = "expired";
          out.expired.push(r.id);
        }
      }
      const clash = this.rows.some(
        (r) =>
          r.id === row.id ||
          (r.pd === row.pd && r.accountId === row.accountId) ||
          (r.accountId === row.accountId && r.state === "open"),
      );
      if (clash) {
        out.existing.push(row.id);
        continue;
      }
      this.rows.push({ ...row, fromNode: row.fromNode ?? null, state: "open" });
      out.inserted.push(row.id);
    }
    return Promise.resolve(out);
  }
}

const candidate = (accountId: string, extra: Partial<ProposalCandidateRow> = {}): ProposalCandidateRow => ({
  accountId,
  tier: "free",
  status: "active",
  termsVersion: TERMS_VERSION,
  residencyDeclared: "DE",
  ipCountry: null,
  consentAt: new Date("2026-12-04T12:00:00Z"),
  lastMovePeriod: null,
  ...extra,
});

let server: ReplayServer;
let dir: string;
let archive: FileArchive;
let store: MemoryStore;
/** Today's real snapshot standing in for the 14 days before it, so the history filters are complete. */
let fullHistory: HistorySource;

beforeAll(async () => {
  server = await startReplayServer(periodRoutes(PD));
});
afterAll(() => server.close());
beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "restaker-propose-"));
  archive = new FileArchive(dir);
  await runSnapshotJob({ mirror: mirror(), archive }, { period: PD });
  const [today] = archiveHistory(archive)(PD, PD);
  if (!today) throw new Error("no archived day");
  fullHistory = (from, to) => {
    const days = [];
    for (let p = from; p <= to; p++) days.push({ ...today, snapshot: { ...today.snapshot, period: p } });
    return days;
  };
  store = new MemoryStore();
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const mirror = () =>
  new Mirror([{ name: "replay", baseUrl: server.baseUrl }], { retry: { sleep: async () => undefined } });
const deps = (extra: { accounts?: AccountSource; history?: HistorySource } = {}) => ({
  archive,
  store,
  accounts: extra.accounts ?? mirrorAccountSource(mirror()),
  history: extra.history ?? fullHistory,
});

describe("runProposals (real archived period 20792, replayed mirror accounts)", () => {
  it("proposes the real removed-node account to node 49 and records the archive digest", async () => {
    store.clients = [candidate(REMOVED), candidate(HUGE)];
    const s = await runProposals(deps(), { now: NOW });
    const digest = archive.manifest(PD).sha256;
    expect(s).toMatchObject({
      period: PD,
      snapshotHash: digest,
      algo: "wf-v1",
      historyComplete: true,
      excludedNodes: [],
      clients: 2,
      skipped: [{ accountId: HUGE, reason: "too-large" }],
      existing: [],
      expired: [],
    });
    const id = s.proposals[0]?.id ?? "";
    expect(s.inserted).toEqual([id]);
    // Opaque: 16 random bytes in base64url, nothing derived from the account or the period.
    expect(id).toMatch(/^[A-Za-z0-9_-]{22}$/);
    expect(id).not.toContain(REMOVED.slice(4));
    expect(id).not.toContain(String(PD));
    expect(s.proposals).toEqual([
      {
        id,
        accountId: REMOVED,
        fromNode: 27,
        toNode: 49,
        stakeHbar: expect.stringMatching(/^1,?074,?882\./) as unknown,
        gainDayTinybar: (1_074_882n * 4967n).toString(),
        forfeitTinybar: "0",
      },
    ]);
    expect(store.rows).toEqual([
      expect.objectContaining({
        id,
        pd: PD,
        accountId: REMOVED,
        fromNode: 27,
        toNode: 49,
        stake: 107_488_236_357_354n,
        rFrom: 0n,
        rTo: 4967n,
        forfeit: 0n,
        algo: "wf-v1",
        snapshotSha: digest,
        state: "open",
        expiresAt: EXPIRES,
      }),
    ]);
  });

  it("is idempotent per (client, period): a re-run writes nothing new", async () => {
    store.clients = [candidate(REMOVED)];
    await runProposals(deps(), { now: NOW });
    const again = await runProposals(deps(), { now: new Date("2026-12-05T09:00:00Z") });
    expect(again.inserted).toEqual([]);
    expect(again.proposals).toEqual([]);
    expect(again.skipped).toEqual([{ accountId: REMOVED, reason: "already-proposed" }]);
    expect(store.rows).toHaveLength(1);
  });

  it("issues opaque proposal IDs: 16 random bytes, base64url, never repeated", () => {
    const ids = Array.from({ length: 1000 }, () => newProposalId());
    expect(new Set(ids).size).toBe(ids.length);
    for (const id of ids) {
      expect(id).toMatch(/^[A-Za-z0-9_-]{22}$/);
      expect(Buffer.from(id, "base64url")).toHaveLength(16);
    }
  });

  it("counts today's proposals as committed room: a second client cannot take the same space", async () => {
    // Another client's signed 10M HBAR move to node 49 (1.6M rewarded) makes node 43 (7.4M) the least full.
    store.rows.push({
      id: newProposalId(),
      pd: PD,
      accountId: "0.0.999",
      fromNode: 27,
      toNode: 49,
      stake: 10_000_000n * 100_000_000n,
      rFrom: 0n,
      rTo: 4967n,
      gainDay: 0n,
      forfeit: 0n,
      algo: "wf-v1",
      snapshotSha: "x",
      state: "signed",
      expiresAt: EXPIRES,
    });
    store.clients = [candidate(REMOVED)];
    const s = await runProposals(deps(), { now: NOW });
    expect(s.proposals.map((p) => [p.accountId, p.toNode])).toEqual([[REMOVED, 43]]);
  });

  it("refuses at and after 23:45 UTC, before touching the store", async () => {
    store.clients = [candidate(REMOVED)];
    await expect(runProposals(deps(), { now: new Date("2026-12-05T23:45:00Z") })).rejects.toThrow(
      SigningWindowClosedError,
    );
    expect(store.writes).toBe(0);
    const s = await runProposals(deps(), { now: new Date("2026-12-05T23:44:59Z") });
    expect(s.inserted).toHaveLength(1);
  });

  it("refuses while the operator's proposals kill switch is off", async () => {
    store.clients = [candidate(REMOVED)];
    store.controls.set("proposals", {
      key: "proposals",
      enabled: false,
      reason: "formula drift",
      changedAt: NOW,
      changedBy: "ops",
    });
    const err = await runProposals(deps(), { now: NOW }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(KillSwitchError);
    expect((err as Error).message).toContain("formula drift");
    expect(store.writes).toBe(0);
    // Fee pulls being off does not stop proposals.
    store.controls.clear();
    store.controls.set("fee_pulls", {
      key: "fee_pulls",
      enabled: false,
      reason: "allowance anomaly",
      changedAt: NOW,
      changedBy: "ops",
    });
    expect((await runProposals(deps(), { now: NOW })).inserted).toHaveLength(1);
  });

  it("refuses without today's archived snapshot", async () => {
    await expect(runProposals(deps(), { now: new Date("2026-12-06T02:00:00Z") })).rejects.toThrow(
      StaleSnapshotError,
    );
  });

  it("gates consent: old terms, Nigerian residence or IP, a live open proposal, an unknown account", async () => {
    store.clients = [
      candidate(REMOVED, { termsVersion: "old-terms" }),
      candidate("0.0.10000001", { residencyDeclared: "NG" }),
      candidate("0.0.10000002", { ipCountry: "NG" }),
      candidate("0.0.10000003"),
      candidate("0.0.10000004"),
    ];
    store.rows.push({
      id: newProposalId(),
      pd: PD - 1,
      accountId: "0.0.10000003",
      fromNode: 27,
      toNode: 3,
      stake: 1n,
      rFrom: 0n,
      rTo: 1n,
      gainDay: 0n,
      forfeit: 0n,
      algo: "wf-v1",
      snapshotSha: "x",
      state: "open",
      expiresAt: new Date("2026-12-05T23:45:00Z"), // not yet expired
    });
    const s = await runProposals(deps(), { now: NOW });
    expect(s.skipped).toEqual([
      { accountId: "0.0.10000001", reason: "recommendation-gated" },
      { accountId: "0.0.10000002", reason: "recommendation-gated" },
      { accountId: "0.0.10000003", reason: "open-proposal" },
      { accountId: "0.0.10000004", reason: "account-unavailable" }, // the mirror has no such account
      { accountId: REMOVED, reason: "terms-outdated" },
    ]);
    expect(s.proposals).toEqual([]);
  });

  it("expires a client's stale open proposal from an earlier period and proposes again", async () => {
    store.clients = [candidate(REMOVED)];
    const stale = newProposalId();
    store.rows.push({
      id: stale,
      pd: PD - 1,
      accountId: REMOVED,
      fromNode: 27,
      toNode: 3,
      stake: 1n,
      rFrom: 0n,
      rTo: 1n,
      gainDay: 0n,
      forfeit: 0n,
      algo: "wf-v1",
      snapshotSha: "x",
      state: "open",
      expiresAt: new Date("2026-12-04T23:45:00Z"),
    });
    const s = await runProposals(deps(), { now: NOW });
    expect(s.expired).toEqual([stale]);
    const fresh = s.proposals[0]?.id;
    expect(fresh).not.toBe(stale);
    expect(s.inserted).toEqual([fresh]);
    expect(store.rows.filter((r) => r.state === "open").map((r) => r.id)).toEqual([fresh]);
  });

  it("skips a client who moved in the last 30 periods", async () => {
    store.clients = [candidate(REMOVED, { lastMovePeriod: PD - 10 })];
    const s = await runProposals(deps(), { now: NOW });
    expect(s.skipped).toEqual([{ accountId: REMOVED, reason: "moved-recently" }]);
  });

  it("never targets a node the operator flagged as leaving", async () => {
    store.clients = [candidate(REMOVED)];
    store.leaving = [49];
    const s = await runProposals(deps(), { now: NOW });
    expect(s.excludedNodes).toEqual([{ nodeId: 49, reason: "leaving (operator-confirmed)" }]);
    expect(s.proposals[0]?.toNode).toBeDefined();
    expect(s.proposals[0]?.toNode).not.toBe(49);
  });

  it("fails closed with only one archived day: every node is unknown history, nothing is proposed", async () => {
    store.clients = [candidate(REMOVED)];
    const s = await runProposals({ archive, store, accounts: mirrorAccountSource(mirror()) }, { now: NOW });
    expect(s.historyComplete).toBe(false);
    expect(s.excludedNodes.every((n) => n.reason === "new-or-unknown-history")).toBe(true);
    expect(s.excludedNodes.length).toBeGreaterThan(0);
    expect(s.skipped).toEqual([{ accountId: REMOVED, reason: "no-capacity" }]);
    expect(store.rows).toEqual([]);
  });
});

const ownerUrl = process.env["TEST_MIGRATION_DATABASE_URL"];
const appUrl = process.env["TEST_DATABASE_URL"];

describe.skipIf(!ownerUrl || !appUrl)("runProposals with Postgres (live database)", () => {
  let conn: ReturnType<typeof createDb>;
  let saved: (typeof operatorControls.$inferSelect)[] = [];
  // A test-only account ID, carrying the real removed-node account's mirror state.
  const ID = "0.0.999200001";
  const accounts: AccountSource = async (id) => {
    if (id !== ID) throw new Error(`not a test account: ${id}`);
    return { ...(await mirrorAccountSource(mirror())(REMOVED)), accountId: ID };
  };
  const clean = async () => {
    await conn.db.delete(proposals).where(eq(proposals.accountId, ID));
    await conn.db.delete(consents).where(eq(consents.accountId, ID));
    await conn.db.delete(clients).where(eq(clients.accountId, ID));
  };
  const restoreSwitch = async () => {
    await conn.db.delete(operatorControls).where(eq(operatorControls.key, "proposals"));
    const before = saved.find((s) => s.key === "proposals");
    if (before) await conn.db.insert(operatorControls).values(before);
  };

  beforeAll(async () => {
    await migrateDatabase(ownerUrl ?? "");
    conn = createDb(appUrl ?? "");
    saved = await conn.db.select().from(operatorControls);
    await clean();
  });
  afterAll(async () => {
    await restoreSwitch();
    await clean();
    await conn.close();
  });

  it("reads consented clients, writes the proposal once with an audit row, and obeys the switch", async () => {
    await conn.db.delete(operatorControls).where(eq(operatorControls.key, "proposals"));
    await conn.db.insert(clients).values({ accountId: ID, walletKind: "hashpack", status: "active" });
    await conn.db.insert(consents).values({
      accountId: ID,
      termsVersion: TERMS_VERSION,
      disclosureHash: "c".repeat(64),
      residencyDeclared: "DE",
      signedChallenge: "sig",
      ts: new Date("2026-12-04T12:00:00Z"),
    });
    const live = { ...deps({ accounts }), store: dbProposalStore(conn.db, "test:propose") };

    const s = await runProposals(live, { now: NOW });
    // The shared database may hold other clients: look only at this one.
    const id = s.proposals.find((p) => p.accountId === ID)?.id ?? "";
    expect(id).toMatch(/^[A-Za-z0-9_-]{22}$/);
    expect(s.inserted).toContain(id);
    const rows = await conn.db.select().from(proposals).where(eq(proposals.accountId, ID));
    expect(rows).toEqual([
      expect.objectContaining({
        id,
        pd: PD,
        fromNode: 27,
        toNode: 49,
        stake: 107_488_236_357_354n,
        state: "open",
        expiresAt: EXPIRES,
        snapshotSha: archive.manifest(PD).sha256,
      }),
    ]);
    const audit = await conn.db
      .select()
      .from(auditLog)
      .where(and(eq(auditLog.entity, "proposal"), inArray(auditLog.entityId, [id])));
    expect(audit.some((a) => a.action === "create" && a.actor === "test:propose")).toBe(true);

    const again = await runProposals(live, { now: NOW });
    expect(again.inserted).toEqual([]);
    expect(again.skipped).toContainEqual({ accountId: ID, reason: "already-proposed" });
    // Even past the job's own check, the database refuses a second (client, period) row under a new ID.
    const [row] = rows;
    if (!row) throw new Error("no proposal row");
    const other = newProposalId();
    const raced = await live.store.writeProposals([{ ...row, id: other }], NOW);
    expect(raced).toEqual({ inserted: [], existing: [other], expired: [] });
    expect(
      (await conn.db.select().from(proposals).where(eq(proposals.accountId, ID))).map((r) => r.id),
    ).toEqual([id]);

    await setControl(conn.db, "proposals", {
      enabled: false,
      reason: "test: drift",
      actor: "test",
      now: NOW,
    });
    await expect(runProposals(live, { now: NOW })).rejects.toThrow(KillSwitchError);
    await restoreSwitch();
  });
});
