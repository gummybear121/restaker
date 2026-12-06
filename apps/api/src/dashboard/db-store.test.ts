import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type {
  AllowanceWatchRow,
  Db,
  ExecutionRecord,
  FeeAssessmentRow,
  FeeCollectionRow,
  NextFee,
  ProposalRow,
} from "@restaker/db";
import { clients, createDb, executions, feeAssessments, feeCollections, proposals } from "@restaker/db";
// Not exported by @restaker/db; the migrations the packages/db tests apply.
import { migrateDatabase } from "../../../../packages/db/src/migrate.ts";
import type { DashboardDbQueries } from "./db-store.ts";
import { calendarMonth, createDbDashboardStore, monthsBetween } from "./db-store.ts";

const HBAR = 100_000_000n;
const SHA = (n: number) => n.toString(16).padStart(64, "0");

describe("calendar months", () => {
  it("are the UTC months around a period", () => {
    // 2026-12-06 is period 20793; December 2026 is 20788..20818.
    expect(calendarMonth(20793)).toEqual({ from: 20788, to: 20818 });
    expect(calendarMonth(20788)).toEqual({ from: 20788, to: 20818 });
    // February 2028 has 29 days.
    const feb = calendarMonth(Date.UTC(2028, 1, 15) / 86_400_000);
    expect(feb.to - feb.from + 1).toBe(29);
  });

  it("cover a 365-day window with 13 months, newest first", () => {
    const months = monthsBetween(20793 - 365, 20793);
    expect(months).toHaveLength(13);
    expect(months[0]).toEqual({ from: 20788, to: 20818 });
    expect(months.at(-1)).toEqual(calendarMonth(20793 - 365));
    for (let i = 1; i < months.length; i++) expect(months[i]?.to).toBe((months[i - 1]?.from ?? 0) - 1);
  });
});

/**
 * In-memory tables, read by fakes of the packages/db queries with the same filters and order as the
 * SQL (see allowance-store, controls, payout-store, reconcile-store, shadow-store and fee-store).
 */
interface Tables {
  clients: (AllowanceWatchRow & { consented: boolean })[];
  proposals: ProposalRow[];
  executions: Map<string, ExecutionRecord>;
  assessments: FeeAssessmentRow[];
  collections: FeeCollectionRow[];
}

function fakeQueries(t: Tables): DashboardDbQueries {
  const byId = <T extends { accountId: string }>(a: T, b: T) => (a.accountId < b.accountId ? -1 : 1);
  return {
    allowanceWatchClients: async () =>
      t.clients
        .filter(
          (c) =>
            (c.tier === "paid" && c.status !== "offboarded" && c.walletKind !== "ledger") ||
            (c.allowanceCap ?? 0n) > 0n,
        )
        .map(({ consented: _c, ...row }) => row)
        .sort(byId),
    proposalCandidates: async () =>
      t.clients
        .filter((c) => c.consented && (c.status === "onboarding" || c.status === "active"))
        .map((c) => ({
          accountId: c.accountId,
          tier: c.tier,
          status: c.status as "onboarding" | "active",
          termsVersion: "2026-12",
          residencyDeclared: "CH",
          ipCountry: null,
          consentAt: new Date(0),
          lastMovePeriod: null,
        })),
    payoutKeeperClients: async () =>
      t.clients
        .filter((c) => c.status === "active" || c.status === "paused")
        .map((c) => ({ accountId: c.accountId, tier: c.tier }))
        .sort(byId),
    listOpenProposals: async () =>
      t.proposals
        .filter((p) => p.state === "open" || p.state === "signed")
        .sort((a, b) => a.pd - b.pd || (a.id < b.id ? -1 : 1))
        .map((p) => ({
          id: p.id,
          pd: p.pd,
          accountId: p.accountId,
          fromNode: p.fromNode,
          toNode: p.toNode,
          state: p.state as "open" | "signed",
          expiresAt: p.expiresAt,
          optHashInLedger: true,
        })),
    proposalsOpenOrFor: async (_db, pd) => t.proposals.filter((p) => p.state === "open" || p.pd === pd),
    shadowProposals: async (_db, from, to) =>
      t.proposals
        .filter((p) => p.pd >= from && p.pd <= to)
        .sort((a, b) => a.pd - b.pd || (a.accountId < b.accountId ? -1 : 1))
        .map(({ expiresAt: _e, ...row }) => row),
    getExecution: async (_db, id) => t.executions.get(id),
    feeAssessmentForMonth: async (_db, accountId, month) =>
      t.assessments.find((a) => a.accountId === accountId && a.pdFrom <= month.to && a.pdTo >= month.from),
    getFeeCollection: async (_db, id) => t.collections.find((c) => c.assessmentId === id),
    nextFees: async (_db, ids) => {
      const out = new Map<string, NextFee>();
      const unpaid = t.assessments
        .filter(
          (a) =>
            ids.includes(a.accountId) &&
            a.fee > 0n &&
            !t.collections.some((c) => c.assessmentId === a.id && c.result === "SUCCESS"),
        )
        .sort((a, b) => b.pdTo - a.pdTo);
      for (const a of unpaid) {
        if (!out.has(a.accountId)) out.set(a.accountId, { assessmentId: a.id, fee: a.fee, pdTo: a.pdTo });
      }
      return out;
    },
  };
}

const A = "0.0.1001";
const B = "0.0.1002";
const PD = 20793;

function proposalRow(accountId: string, pd: number, over: Partial<ProposalRow> = {}): ProposalRow {
  return {
    id: `pd${pd}-${accountId.replaceAll(".", "_")}`,
    pd,
    accountId,
    fromNode: 3,
    toNode: 5,
    stake: 2_000_000n * HBAR,
    rFrom: 1_000n,
    rTo: 4_967n,
    gainDay: 1n,
    forfeit: 2n,
    algo: "wf-v1",
    snapshotSha: SHA(pd),
    state: "executed",
    expiresAt: new Date((pd * 86_400 + 85_500) * 1000),
    ...over,
  };
}

function assessment(accountId: string, month: { from: number; to: number }, fee: bigint): FeeAssessmentRow {
  return {
    id: `fee_assessed:${accountId}:${month.from}`,
    accountId,
    pdFrom: month.from,
    pdTo: month.to,
    extra: fee * 6n,
    forfeitNet: 0n,
    fee,
    basisHashes: [SHA(1)],
  };
}

function tables(): Tables {
  const nov = calendarMonth(PD - 30);
  const oct = calendarMonth(PD - 60);
  const executed = proposalRow(A, PD - 10);
  const failed = proposalRow(A, PD - 5, { state: "failed" });
  const expired = proposalRow(A, PD - 4, { state: "expired" });
  const other = proposalRow(B, PD - 3);
  return {
    clients: [
      {
        accountId: A,
        tier: "paid",
        walletKind: "hashpack",
        status: "active",
        allowanceCap: 300n * HBAR,
        optHashInLedger: true,
        consented: true,
      },
      {
        accountId: B,
        tier: "free",
        walletKind: "kabila",
        status: "onboarding",
        allowanceCap: null,
        optHashInLedger: true,
        consented: true,
      },
      {
        accountId: "0.0.1003",
        tier: "free",
        walletKind: "ledger",
        status: "paused",
        allowanceCap: null,
        optHashInLedger: true,
        consented: false,
      },
      {
        accountId: "0.0.1004",
        tier: "free",
        walletKind: "manual",
        status: "offboarded",
        allowanceCap: null,
        optHashInLedger: true,
        consented: false,
      },
    ],
    proposals: [
      executed,
      failed,
      expired,
      other,
      proposalRow(A, PD - 1, { state: "signed" }),
      proposalRow(A, PD, { state: "open", toNode: 35 }),
      proposalRow(B, PD, { state: "open", toNode: 21 }),
    ],
    executions: new Map<string, ExecutionRecord>([
      [executed.id, { txId: `${A}-1-1`, result: "SUCCESS", confirmedPd: PD - 10, path: "direct" }],
      [
        failed.id,
        { txId: `${A}-2-2`, result: "INSUFFICIENT_PAYER_BALANCE", confirmedPd: null, path: "direct" },
      ],
      [other.id, { txId: `${B}-3-3`, result: "SUCCESS", confirmedPd: PD - 3, path: "manual" }],
    ]),
    assessments: [assessment(A, oct, 10n * HBAR), assessment(A, nov, 12n * HBAR), assessment(B, nov, 1n)],
    collections: [
      {
        assessmentId: assessment(A, oct, 10n * HBAR).id,
        txId: "0.0.9-1-1",
        amount: 10n * HBAR,
        method: "allowance",
        result: "SUCCESS",
      },
    ],
  };
}

const noDb = {} as Db;

describe("createDbDashboardStore over packages/db queries", () => {
  it("reads the tier and status from whichever client list has the account", async () => {
    const store = createDbDashboardStore(noDb, fakeQueries(tables()));
    expect(await store.client(A)).toEqual({ accountId: A, tier: "paid", status: "active" });
    expect(await store.client(B)).toEqual({ accountId: B, tier: "free", status: "onboarding" });
    // Paused free client with no current consent: only payoutKeeperClients lists it, without a status.
    expect(await store.client("0.0.1003")).toEqual({ accountId: "0.0.1003", tier: "free", status: null });
    // An offboarded free client is in none of the lists (gap: no client-by-account read).
    expect(await store.client("0.0.1004")).toBeUndefined();
    expect(await store.client("0.0.9999")).toBeUndefined();
  });

  it("returns the account's newest open or signed proposal with every column", async () => {
    const t = tables();
    const store = createDbDashboardStore(noDb, fakeQueries(t));
    const p = await store.currentProposal(A);
    expect(p).toEqual({ ...proposalRow(A, PD, { state: "open", toNode: 35 }), accountId: A });
    expect((await store.currentProposal(B))?.toNode).toBe(21);
    expect(await store.currentProposal("0.0.1003")).toBeUndefined();
  });

  it("lists the account's executions newest first, skipping proposals without one", async () => {
    const store = createDbDashboardStore(noDb, fakeQueries(tables()));
    const rows = await store.recentExecutions(A, { fromPd: PD - 90, toPd: PD, limit: 20 });
    expect(rows.map((r) => [r.pd, r.state, r.result, r.accountId])).toEqual([
      [PD - 5, "failed", "INSUFFICIENT_PAYER_BALANCE", A],
      [PD - 10, "executed", "SUCCESS", A],
    ]);
    expect(await store.recentExecutions(A, { fromPd: PD - 90, toPd: PD, limit: 1 })).toHaveLength(1);
    expect(await store.recentExecutions(A, { fromPd: PD - 7, toPd: PD, limit: 20 })).toHaveLength(1);
    const b = await store.recentExecutions(B, { fromPd: PD - 90, toPd: PD, limit: 20 });
    expect(b.map((r) => [r.accountId, r.path])).toEqual([[B, "manual"]]);
  });

  it("lists the account's assessments with their collections, newest first", async () => {
    const store = createDbDashboardStore(noDb, fakeQueries(tables()));
    const rows = await store.feeAssessments(A, { fromPd: PD - 365, toPd: PD });
    expect(rows.map((r) => [r.accountId, r.fee, r.collection?.result ?? null])).toEqual([
      [A, 12n * HBAR, null],
      [A, 10n * HBAR, "SUCCESS"],
    ]);
    expect((await store.feeAssessments(B, { fromPd: PD - 365, toPd: PD })).map((r) => r.fee)).toEqual([1n]);
    expect(await store.feeAssessments(A, { fromPd: PD - 5, toPd: PD })).toEqual([]);
  });

  it("reports the allowance cap and the next fee for watched clients only", async () => {
    const store = createDbDashboardStore(noDb, fakeQueries(tables()));
    expect(await store.allowance?.(A)).toEqual({
      accountId: A,
      cap: 300n * HBAR,
      nextFee: {
        assessmentId: `fee_assessed:${A}:${calendarMonth(PD - 30).from}`,
        fee: 12n * HBAR,
        pdTo: calendarMonth(PD - 30).to,
      },
    });
    expect(await store.allowance?.(B)).toBeUndefined();
  });
});

/**
 * Against a real Postgres, as the packages/db tests (compose.yaml locally):
 *   TEST_MIGRATION_DATABASE_URL  owner role, applies migrations and grants
 *   TEST_DATABASE_URL            application role restaker_app
 * Skipped when they are not set. Test-only accounts 0.0.7790000x and far-future periods.
 */
const ownerUrl = process.env["TEST_MIGRATION_DATABASE_URL"];
const appUrl = process.env["TEST_DATABASE_URL"];
const LIVE = "0.0.7790000";
const LPD = 99_950;

describe.skipIf(!ownerUrl || !appUrl)("createDbDashboardStore (live database)", () => {
  let conn: ReturnType<typeof createDb>;
  const clean = async () => {
    const like = `'${LIVE}%'`;
    await conn.db.execute(
      `delete from fee_collections where assessment_id in (select id from fee_assessments where account_id like ${like})`,
    );
    await conn.db.execute(`delete from fee_assessments where account_id like ${like}`);
    await conn.db.execute(
      `delete from executions where proposal_id in (select id from proposals where account_id like ${like})`,
    );
    await conn.db.execute(`delete from proposals where account_id like ${like}`);
    await conn.db.execute(`delete from clients where account_id like ${like}`);
  };

  beforeAll(async () => {
    await migrateDatabase(ownerUrl ?? "");
    conn = createDb(appUrl ?? "");
    await clean();
    const month = calendarMonth(LPD - 40);
    await conn.db.insert(clients).values([
      {
        accountId: `${LIVE}1`,
        tier: "paid",
        walletKind: "hashpack",
        status: "active",
        allowanceCap: 300n * HBAR,
      },
      {
        accountId: `${LIVE}2`,
        tier: "paid",
        walletKind: "kabila",
        status: "active",
        allowanceCap: 5n * HBAR,
      },
    ]);
    for (const n of [1, 2]) {
      const acc = `${LIVE}${n}`;
      const done = proposalRow(acc, LPD - 10);
      await conn.db
        .insert(proposals)
        .values([done, proposalRow(acc, LPD, { state: "open", toNode: 30 + n })]);
      await conn.db.insert(executions).values({
        proposalId: done.id,
        txId: `${acc}-1-${n}`,
        result: "SUCCESS",
        confirmedPd: LPD - 10,
        path: "direct",
      });
      const a = assessment(acc, month, BigInt(n) * HBAR);
      await conn.db.insert(feeAssessments).values(a);
      if (n === 1) {
        await conn.db.insert(feeCollections).values({
          assessmentId: a.id,
          txId: `0.0.9-${n}-1`,
          amount: a.fee,
          method: "allowance",
          result: "SUCCESS",
        });
      }
    }
  });
  afterAll(async () => {
    await clean();
    await conn.close();
  });

  it("reads one account's rows and none of the other's", async () => {
    const store = createDbDashboardStore(conn.db);
    const acc = `${LIVE}1`;
    expect(await store.client(acc)).toEqual({ accountId: acc, tier: "paid", status: "active" });
    expect(await store.currentProposal(acc)).toMatchObject({
      accountId: acc,
      pd: LPD,
      toNode: 31,
      state: "open",
    });
    const execs = await store.recentExecutions(acc, { fromPd: LPD - 90, toPd: LPD, limit: 20 });
    expect(execs.map((e) => [e.accountId, e.txId])).toEqual([[acc, `${acc}-1-1`]]);
    const fees = await store.feeAssessments(acc, { fromPd: LPD - 365, toPd: LPD });
    expect(fees.map((f) => [f.accountId, f.fee, f.collection?.amount])).toEqual([[acc, HBAR, HBAR]]);
    expect(await store.allowance?.(acc)).toEqual({ accountId: acc, cap: 300n * HBAR, nextFee: null });
    expect(await store.allowance?.(`${LIVE}2`)).toMatchObject({ nextFee: { fee: 2n * HBAR } });
  });
});
