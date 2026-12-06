import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { HolderAlert } from "@restaker/core";
import type {
  Db,
  HolderClient,
  HolderExecution,
  HolderFeeAssessment,
  NextFee,
  ProposalRow,
  StoredHolderAlert,
} from "@restaker/db";
import {
  clients,
  consents,
  createDb,
  executions,
  feeAssessments,
  feeCollections,
  migrateDatabase,
  proposals,
  recordHolderAlerts,
} from "@restaker/db";
import type { DashboardDbQueries } from "./db-store.ts";
import { createDbDashboardStore } from "./db-store.ts";

const HBAR = 100_000_000n;
const SHA = (n: number) => n.toString(16).padStart(64, "0");
const A = "0.0.1001";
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

const alertOf = (accountId: string, pd: number, nodeId = 9): HolderAlert => ({
  id: `node-removed:${accountId}:${pd}`,
  accountId,
  kind: "node-removed",
  severity: "critical",
  period: pd,
  title: "Your node left the network",
  facts: {
    nodeId,
    nodeAccountId: "0.0.12",
    lastSeenPeriod: pd - 1,
    stakeHbar: 2_000_000n,
    networkRate: 4_967n,
    dailyLoss: 9_934_000_000n,
    pendingRewardForfeited: 1_234_567_890_123n,
  },
});

const noDb = {} as Db;

/** Fakes of the packages/db reads that record their arguments (the SQL is tested in packages/db). */
function fakeQueries(calls: unknown[][]): DashboardDbQueries {
  const client: HolderClient = {
    accountId: A,
    tier: "paid",
    status: "paused",
    walletKind: "hashpack",
    allowanceCap: 300n * HBAR,
    allowanceRemaining: 276n * HBAR,
    allowanceSeenAt: new Date("2026-12-06T00:30:00Z"),
    optHashInLedger: true,
    consent: {
      id: 7n,
      termsVersion: "2026-11",
      disclosureHash: "cd".repeat(32),
      residencyDeclared: "PL",
      ipCountry: "PL",
      ts: new Date("2026-11-20T10:00:00Z"),
    },
  };
  const execution: HolderExecution = {
    ...proposalRow(A, PD - 3),
    proposalId: proposalRow(A, PD - 3).id,
    txId: `${A}-1-1`,
    result: "SUCCESS",
    confirmedPd: PD - 3,
    path: "direct",
  };
  const assessment: HolderFeeAssessment = {
    id: `fee_assessed:${A}:2026-11`,
    accountId: A,
    pdFrom: PD - 35,
    pdTo: PD - 6,
    extra: 60n * HBAR,
    forfeitNet: 0n,
    fee: 10n * HBAR,
    basisHashes: [SHA(1)],
    collection: { txId: "0.0.9-1-1", amount: 10n * HBAR, method: "allowance", result: "SUCCESS" },
  };
  const stored: StoredHolderAlert<HolderAlert> = {
    id: 41n,
    accountId: A,
    kind: "node-removed",
    severity: "critical",
    pd: PD,
    payload: alertOf(A, PD),
    createdAt: new Date("2026-12-06T01:00:00Z"),
    acknowledgedAt: null,
  };
  return {
    clientByAccount: async (_db, id) => {
      calls.push(["clientByAccount", id]);
      return id === A ? client : undefined;
    },
    openProposalFor: async (_db, id) => {
      calls.push(["openProposalFor", id]);
      return id === A ? proposalRow(A, PD, { state: "open", toNode: 35 }) : undefined;
    },
    executionsFor: async (_db, id, sincePd, limit) => {
      calls.push(["executionsFor", id, sincePd, limit]);
      return id === A ? [execution] : [];
    },
    feeAssessmentsFor: async (_db, id, sincePd) => {
      calls.push(["feeAssessmentsFor", id, sincePd]);
      return id === A ? [assessment, { ...assessment, id: "x", collection: null }] : [];
    },
    nextFees: async (_db, ids) => {
      calls.push(["nextFees", ids]);
      const out = new Map<string, NextFee>();
      if (ids.includes(A)) out.set(A, { assessmentId: "x", fee: 12n * HBAR, pdTo: PD - 6 });
      return out;
    },
    holderAlertsFor: async <P>(_db: unknown, id: string, q: unknown) => {
      calls.push(["holderAlertsFor", id, q]);
      return (id === A ? [stored] : []) as unknown as StoredHolderAlert<P>[];
    },
    acknowledgeHolderAlert: async (_db, id, alertId, at) => {
      calls.push(["acknowledgeHolderAlert", id, alertId, at]);
      return id === A && alertId === 41n ? "acknowledged" : "not-found";
    },
  };
}

describe("createDbDashboardStore over the packages/db per-account reads", () => {
  it("maps the client with its allowance and consent, never the IP country", async () => {
    const calls: unknown[][] = [];
    const store = createDbDashboardStore(noDb, fakeQueries(calls));
    expect(await store.client(A)).toEqual({
      accountId: A,
      tier: "paid",
      status: "paused",
      allowanceCap: 300n * HBAR,
      allowanceRemaining: 276n * HBAR,
      allowanceSeenAt: new Date("2026-12-06T00:30:00Z"),
      consent: { termsVersion: "2026-11", residencyDeclared: "PL", ts: new Date("2026-11-20T10:00:00Z") },
    });
    expect(await store.client("0.0.9999")).toBeUndefined();
    expect(calls).toEqual([
      ["clientByAccount", A],
      ["clientByAccount", "0.0.9999"],
    ]);
  });

  it("passes the account and window through to each read and keeps only the dashboard's columns", async () => {
    const calls: unknown[][] = [];
    const store = createDbDashboardStore(noDb, fakeQueries(calls));
    expect(await store.currentProposal(A)).toEqual({
      ...proposalRow(A, PD, { state: "open", toNode: 35 }),
    });
    const execs = await store.recentExecutions(A, { sincePd: PD - 90, limit: 20 });
    expect(execs).toEqual([
      {
        accountId: A,
        proposalId: proposalRow(A, PD - 3).id,
        pd: PD - 3,
        fromNode: 3,
        toNode: 5,
        stake: 2_000_000n * HBAR,
        state: "executed",
        txId: `${A}-1-1`,
        result: "SUCCESS",
        confirmedPd: PD - 3,
        path: "direct",
      },
    ]);
    const fees = await store.feeAssessments(A, { sincePd: PD - 365 });
    expect(fees.map((f) => [f.id, f.fee, f.collection?.result ?? null])).toEqual([
      [`fee_assessed:${A}:2026-11`, 10n * HBAR, "SUCCESS"],
      ["x", 10n * HBAR, null],
    ]);
    expect(fees[0]).not.toHaveProperty("basisHashes");
    expect(await store.nextFee(A)).toEqual({
      accountId: A,
      assessmentId: "x",
      fee: 12n * HBAR,
      pdTo: PD - 6,
    });
    expect(await store.nextFee("0.0.9999")).toBeUndefined();
    expect(calls).toEqual([
      ["openProposalFor", A],
      ["executionsFor", A, PD - 90, 20],
      ["feeAssessmentsFor", A, PD - 365],
      ["nextFees", [A]],
      ["nextFees", ["0.0.9999"]],
    ]);
  });

  it("returns stored alerts with their row id and acknowledgement, and acknowledges for one account", async () => {
    const calls: unknown[][] = [];
    const store = createDbDashboardStore(noDb, fakeQueries(calls));
    expect(await store.alerts(A, { sincePd: PD - 90, limit: 50 })).toEqual([
      { accountId: A, id: 41n, acknowledgedAt: null, alert: alertOf(A, PD) },
    ]);
    const at = new Date("2026-12-06T12:00:00Z");
    expect(await store.acknowledgeAlert(A, 41n, at)).toBe("acknowledged");
    expect(await store.acknowledgeAlert("0.0.1002", 41n, at)).toBe("not-found");
    expect(calls).toEqual([
      ["holderAlertsFor", A, { sincePd: PD - 90, limit: 50 }],
      ["acknowledgeHolderAlert", A, 41n, at],
      ["acknowledgeHolderAlert", "0.0.1002", 41n, at],
    ]);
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
    await conn.db.execute(`delete from holder_alerts where account_id like ${like}`);
    await conn.db.execute(
      `delete from fee_collections where assessment_id in (select id from fee_assessments where account_id like ${like})`,
    );
    await conn.db.execute(`delete from fee_assessments where account_id like ${like}`);
    await conn.db.execute(
      `delete from executions where proposal_id in (select id from proposals where account_id like ${like})`,
    );
    await conn.db.execute(`delete from proposals where account_id like ${like}`);
    await conn.db.execute(`delete from consents where account_id like ${like}`);
    await conn.db.execute(`delete from clients where account_id like ${like}`);
  };
  const alertIds = new Map<string, bigint>();

  beforeAll(async () => {
    await migrateDatabase(ownerUrl ?? "");
    conn = createDb(appUrl ?? "");
    await clean();
    await conn.db.insert(clients).values([
      {
        accountId: `${LIVE}1`,
        tier: "paid",
        walletKind: "hashpack",
        status: "active",
        allowanceCap: 300n * HBAR,
        allowanceRemaining: 290n * HBAR,
        allowanceSeenAt: new Date("2243-08-01T00:30:00Z"),
      },
      {
        accountId: `${LIVE}2`,
        tier: "free",
        walletKind: "kabila",
        status: "paused",
        allowanceCap: 5n * HBAR,
      },
    ]);
    await conn.db.insert(consents).values({
      accountId: `${LIVE}1`,
      termsVersion: "2026-11",
      disclosureHash: "cd".repeat(32),
      residencyDeclared: "CH",
      ipCountry: "DE",
      signedChallenge: "sig-live-1",
      ts: new Date("2243-07-01T10:00:00Z"),
    });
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
      const a = {
        id: `fee_assessed:${acc}:live`,
        accountId: acc,
        pdFrom: LPD - 40,
        pdTo: LPD - 11,
        extra: BigInt(n) * 6n * HBAR,
        forfeitNet: 0n,
        fee: BigInt(n) * HBAR,
        basisHashes: [SHA(1)],
      };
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
      const [row] = await recordHolderAlerts(conn.db, [
        {
          accountId: acc,
          kind: "node-removed",
          severity: "critical",
          pd: LPD,
          payload: alertOf(acc, LPD, n),
        },
      ]);
      if (row) alertIds.set(acc, row.id);
    }
  });
  afterAll(async () => {
    await clean();
    await conn.close();
  });

  it("reads one account's rows and none of the other's", async () => {
    const store = createDbDashboardStore(conn.db);
    const acc = `${LIVE}1`;
    expect(await store.client(acc)).toEqual({
      accountId: acc,
      tier: "paid",
      status: "active",
      allowanceCap: 300n * HBAR,
      allowanceRemaining: 290n * HBAR,
      allowanceSeenAt: new Date("2243-08-01T00:30:00Z"),
      consent: { termsVersion: "2026-11", residencyDeclared: "CH", ts: new Date("2243-07-01T10:00:00Z") },
    });
    // A paused free client without consent is still found, with its status.
    expect(await store.client(`${LIVE}2`)).toMatchObject({ tier: "free", status: "paused", consent: null });
    expect(await store.currentProposal(acc)).toMatchObject({
      accountId: acc,
      pd: LPD,
      toNode: 31,
      state: "open",
    });
    const execs = await store.recentExecutions(acc, { sincePd: LPD - 90, limit: 20 });
    expect(execs.map((e) => [e.accountId, e.txId])).toEqual([[acc, `${acc}-1-1`]]);
    const fees = await store.feeAssessments(acc, { sincePd: LPD - 365 });
    expect(fees.map((f) => [f.accountId, f.fee, f.collection?.amount])).toEqual([[acc, HBAR, HBAR]]);
    expect(await store.nextFee(acc)).toBeUndefined();
    expect(await store.nextFee(`${LIVE}2`)).toMatchObject({ accountId: `${LIVE}2`, fee: 2n * HBAR });
    const alerts = await store.alerts(acc, { sincePd: LPD - 90, limit: 50 });
    expect(alerts).toEqual([
      { accountId: acc, id: alertIds.get(acc), acknowledgedAt: null, alert: alertOf(acc, LPD, 1) },
    ]);
  });

  it("acknowledges only the account's own alert", async () => {
    const store = createDbDashboardStore(conn.db);
    const mine = alertIds.get(`${LIVE}1`) ?? 0n;
    const theirs = alertIds.get(`${LIVE}2`) ?? 0n;
    const at = new Date("2243-08-02T09:00:00Z");
    expect(await store.acknowledgeAlert(`${LIVE}1`, theirs, at)).toBe("not-found");
    expect(await store.acknowledgeAlert(`${LIVE}1`, mine, at)).toBe("acknowledged");
    expect(await store.acknowledgeAlert(`${LIVE}1`, mine, new Date())).toBe("already");
    expect((await store.alerts(`${LIVE}1`, { sincePd: LPD, limit: 50 }))[0]?.acknowledgedAt).toEqual(at);
    expect((await store.alerts(`${LIVE}2`, { sincePd: LPD, limit: 50 }))[0]?.acknowledgedAt).toBeNull();
  });
});
