import { inArray, like } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  acknowledgeHolderAlert,
  decodeJsonb,
  encodeJsonb,
  getHolderAlertState,
  holderAlertClients,
  holderAlertsFor,
  recordHolderAlerts,
  saveHolderAlertState,
  storeHolderAlertRun,
  type NewHolderAlert,
} from "../src/holder-alerts-store.ts";
import { clientByAccount, executionsFor, feeAssessmentsFor, openProposalFor } from "../src/holder-reads.ts";
import { migrateDatabase } from "../src/migrate.ts";
import {
  auditLog,
  clients,
  consents,
  executions,
  feeAssessments,
  feeCollections,
  holderAlertRecords,
  holderAlertState,
  proposals,
} from "../src/schema.ts";
import { createDb } from "../src/store.ts";

const ownerUrl = process.env["TEST_MIGRATION_DATABASE_URL"];
const appUrl = process.env["TEST_DATABASE_URL"];

describe("encodeJsonb / decodeJsonb", () => {
  it("round-trips bigints exactly and drops undefined keys", () => {
    const value = {
      a: 123456789012345678901234567890n,
      b: [1n, "x", null, 2],
      c: { d: undefined, e: -5n, f: { $bigint: "7" } },
    };
    const encoded = encodeJsonb(value);
    expect(JSON.parse(JSON.stringify(encoded))).toEqual(encoded);
    expect(encoded).toEqual({
      a: { $bigint: "123456789012345678901234567890" },
      b: [{ $bigint: "1" }, "x", null, 2],
      c: { e: { $bigint: "-5" }, f: { $bigint: "7" } },
    });
    expect(decodeJsonb(encoded)).toEqual({ a: value.a, b: value.b, c: { e: -5n, f: 7n } });
  });
});

describe.skipIf(!ownerUrl || !appUrl)("holder reads and alert store (live database)", () => {
  /** Test-only IDs: accounts 0.0.9993000x, far-future periods 99_00x. */
  const ACC = "0.0.9993000";
  const acc = (n: number) => `${ACC}${n}`;
  let conn: ReturnType<typeof createDb>;
  let owner: ReturnType<typeof createDb>;

  const clean = async () => {
    const mine = like(clients.accountId, `${ACC}%`);
    await owner.db.delete(auditLog).where(like(auditLog.entityId, `${ACC}%`));
    await conn.db.delete(holderAlertRecords).where(like(holderAlertRecords.accountId, `${ACC}%`));
    await conn.db.delete(holderAlertState).where(like(holderAlertState.accountId, `${ACC}%`));
    const asm = conn.db
      .select({ id: feeAssessments.id })
      .from(feeAssessments)
      .where(like(feeAssessments.accountId, `${ACC}%`));
    await conn.db.delete(feeCollections).where(inArray(feeCollections.assessmentId, asm));
    await conn.db.delete(feeAssessments).where(like(feeAssessments.accountId, `${ACC}%`));
    const props = conn.db
      .select({ id: proposals.id })
      .from(proposals)
      .where(like(proposals.accountId, `${ACC}%`));
    await conn.db.delete(executions).where(inArray(executions.proposalId, props));
    await conn.db.delete(proposals).where(like(proposals.accountId, `${ACC}%`));
    await conn.db.delete(consents).where(like(consents.accountId, `${ACC}%`));
    await conn.db.delete(clients).where(mine);
  };

  const EXPIRES = new Date("2241-01-01T23:45:00Z");
  const proposal = (n: number, pd: number, state: (typeof proposals.$inferInsert)["state"]) => ({
    id: `proposal:${acc(n)}:${pd}`,
    pd,
    accountId: acc(n),
    fromNode: 3,
    toNode: 7,
    stake: 1_000_00000000n,
    rFrom: 10_000n,
    rTo: 12_000n,
    gainDay: 2_000_000n,
    forfeit: 0n,
    algo: "wf-v1",
    snapshotSha: "ab".repeat(32),
    state,
    expiresAt: EXPIRES,
  });
  const asm = (n: number, month: number, fee: bigint) => ({
    id: `fee_assessed:${acc(n)}:9${String(month).padStart(3, "0")}-01`,
    accountId: acc(n),
    pdFrom: 99_000 + month * 30,
    pdTo: 99_000 + month * 30 + 29,
    extra: fee * 7n,
    forfeitNet: 0n,
    fee,
    basisHashes: [`h${month}`],
  });
  const consent = (n: number, termsVersion: string, at: string) => ({
    accountId: acc(n),
    termsVersion,
    disclosureHash: "cd".repeat(32),
    residencyDeclared: "PL",
    ipCountry: "PL",
    signedChallenge: `sig-${n}-${termsVersion}`,
    ts: new Date(at),
  });

  beforeAll(async () => {
    await migrateDatabase(ownerUrl ?? "");
    conn = createDb(appUrl ?? "");
    owner = createDb(ownerUrl ?? "");
    await clean();
    await conn.db.insert(clients).values([
      { accountId: acc(1), tier: "paid", walletKind: "hashpack", status: "active", allowanceCap: 500n },
      // Free, paused, no consent on file: no job-level list carries it with its status.
      { accountId: acc(2), tier: "free", walletKind: "kabila", status: "paused", optHashInLedger: false },
      { accountId: acc(3), tier: "paid", walletKind: "ledger", status: "offboarded", allowanceCap: 0n },
    ]);
    await conn.db
      .insert(consents)
      .values([
        consent(1, "2026-01", "2026-01-05T10:00:00Z"),
        consent(1, "2026-11", "2026-11-20T10:00:00Z"),
        consent(3, "2026-01", "2026-02-01T00:00:00Z"),
      ]);
    await conn.db
      .insert(proposals)
      .values([
        proposal(1, 99_001, "executed"),
        proposal(1, 99_002, "failed"),
        proposal(1, 99_003, "expired"),
        proposal(1, 99_004, "signed"),
        proposal(1, 99_005, "open"),
        proposal(3, 99_001, "signed"),
        proposal(3, 99_002, "rejected"),
      ]);
    await conn.db.insert(executions).values([
      {
        proposalId: proposal(1, 99_001, "executed").id,
        txId: `${acc(1)}-8639000000-000000001`,
        result: "SUCCESS",
        confirmedPd: 99_002,
        path: "direct",
      },
      {
        proposalId: proposal(1, 99_002, "failed").id,
        txId: `${acc(1)}-8639086400-000000001`,
        result: "INSUFFICIENT_PAYER_BALANCE",
        confirmedPd: null,
        path: "schedule",
      },
    ]);
    await conn.db.insert(feeAssessments).values([asm(1, 1, 1_000n), asm(1, 2, 2_000n), asm(1, 3, 0n)]);
    await conn.db.insert(feeCollections).values([
      {
        assessmentId: asm(1, 1, 0n).id,
        txId: "0.0.1-8639000000-000000001",
        amount: 1_000n,
        method: "allowance",
        result: "SUCCESS",
      },
      {
        assessmentId: asm(1, 2, 0n).id,
        txId: "0.0.1-8641592000-000000001",
        amount: 2_000n,
        method: "allowance",
        result: "PENDING",
      },
    ]);
  });
  afterAll(async () => {
    await clean();
    await conn.close();
    await owner.close();
  });

  it("clientByAccount: any status, with the latest consent", async () => {
    expect(await clientByAccount(conn.db, acc(1))).toEqual({
      accountId: acc(1),
      tier: "paid",
      status: "active",
      walletKind: "hashpack",
      allowanceCap: 500n,
      allowanceRemaining: null,
      allowanceSeenAt: null,
      optHashInLedger: true,
      consent: {
        id: expect.any(BigInt) as bigint,
        termsVersion: "2026-11",
        disclosureHash: "cd".repeat(32),
        residencyDeclared: "PL",
        ipCountry: "PL",
        ts: new Date("2026-11-20T10:00:00Z"),
      },
    });
  });

  it("clientByAccount: a paused free client without consent, and an offboarded one, with their status", async () => {
    expect(await clientByAccount(conn.db, acc(2))).toEqual({
      accountId: acc(2),
      tier: "free",
      status: "paused",
      walletKind: "kabila",
      allowanceCap: null,
      allowanceRemaining: null,
      allowanceSeenAt: null,
      optHashInLedger: false,
      consent: null,
    });
    expect(await clientByAccount(conn.db, acc(3))).toMatchObject({
      status: "offboarded",
      tier: "paid",
      walletKind: "ledger",
      allowanceCap: 0n,
      consent: { termsVersion: "2026-01" },
    });
    expect(await clientByAccount(conn.db, acc(9))).toBeUndefined();
  });

  it("openProposalFor: the newest open or signed proposal, the full row", async () => {
    expect(await openProposalFor(conn.db, acc(1))).toEqual(proposal(1, 99_005, "open"));
    expect(await openProposalFor(conn.db, acc(3))).toEqual(proposal(3, 99_001, "signed"));
    expect(await openProposalFor(conn.db, acc(2))).toBeUndefined();
  });

  it("executionsFor: proposals with an execution, newest first, from sincePd, at most limit", async () => {
    const all = await executionsFor(conn.db, acc(1), 0, 10);
    expect(all.map((e) => [e.pd, e.state, e.result, e.confirmedPd, e.path])).toEqual([
      [99_002, "failed", "INSUFFICIENT_PAYER_BALANCE", null, "schedule"],
      [99_001, "executed", "SUCCESS", 99_002, "direct"],
    ]);
    expect(all[1]).toEqual({
      accountId: acc(1),
      proposalId: proposal(1, 99_001, "executed").id,
      pd: 99_001,
      fromNode: 3,
      toNode: 7,
      stake: 1_000_00000000n,
      rFrom: 10_000n,
      rTo: 12_000n,
      gainDay: 2_000_000n,
      forfeit: 0n,
      state: "executed",
      txId: `${acc(1)}-8639000000-000000001`,
      result: "SUCCESS",
      confirmedPd: 99_002,
      path: "direct",
    });
    expect((await executionsFor(conn.db, acc(1), 0, 1)).map((e) => e.pd)).toEqual([99_002]);
    expect((await executionsFor(conn.db, acc(1), 99_002, 10)).map((e) => e.pd)).toEqual([99_002]);
    expect(await executionsFor(conn.db, acc(3), 0, 10)).toEqual([]);
  });

  it("feeAssessmentsFor: assessments with their collections, newest first, from sincePd", async () => {
    const rows = await feeAssessmentsFor(conn.db, acc(1), 0);
    expect(rows.map((r) => [r.pdTo, r.fee, r.collection?.result ?? null])).toEqual([
      [99_119, 0n, null],
      [99_089, 2_000n, "PENDING"],
      [99_059, 1_000n, "SUCCESS"],
    ]);
    expect(rows[2]).toEqual({
      ...asm(1, 1, 1_000n),
      collection: {
        txId: "0.0.1-8639000000-000000001",
        amount: 1_000n,
        method: "allowance",
        result: "SUCCESS",
      },
    });
    expect((await feeAssessmentsFor(conn.db, acc(1), 99_089)).map((r) => r.pdTo)).toEqual([99_119, 99_089]);
    expect(await feeAssessmentsFor(conn.db, acc(2), 0)).toEqual([]);
  });

  it("holderAlertClients: every client but offboarded", async () => {
    const mine = (await holderAlertClients(conn.db)).filter((c) => c.accountId.startsWith(ACC));
    expect(mine).toEqual([
      { accountId: acc(1), tier: "paid", status: "active" },
      { accountId: acc(2), tier: "free", status: "paused" },
    ]);
  });

  it("alert state: upserts, and never goes back to an earlier period", async () => {
    expect(await getHolderAlertState(conn.db, acc(1))).toBeUndefined();
    const s1 = { accountId: acc(1), period: 99_010, nodeId: 7, node: "ok", stale: null, lastAlerted: {} };
    expect(await saveHolderAlertState(conn.db, { accountId: acc(1), pd: 99_010, state: s1 })).toBe(true);
    expect(await getHolderAlertState(conn.db, acc(1))).toMatchObject({
      accountId: acc(1),
      pd: 99_010,
      state: s1,
    });
    const older = { ...s1, period: 99_009 };
    expect(await saveHolderAlertState(conn.db, { accountId: acc(1), pd: 99_009, state: older })).toBe(false);
    const rerun = { ...s1, node: "over-cap" };
    expect(await saveHolderAlertState(conn.db, { accountId: acc(1), pd: 99_010, state: rerun })).toBe(true);
    expect((await getHolderAlertState(conn.db, acc(1)))?.state).toEqual(rerun);
  });

  it("alerts: idempotent per account, kind and period; read newest first; acknowledged once", async () => {
    const alert = (n: number, kind: string, severity: string, pd: number): NewHolderAlert => ({
      accountId: acc(n),
      kind,
      severity,
      pd,
      payload: {
        id: `${kind}:${acc(n)}:${pd}`,
        kind,
        severity,
        accountId: acc(n),
        period: pd,
        title: kind,
        facts: { nodeId: 7, dailyLoss: 123_456_789_012n, nodeAccountId: undefined },
      },
    });
    const first = await recordHolderAlerts(conn.db, [
      alert(1, "node-removed", "critical", 99_011),
      alert(1, "stale", "warning", 99_011),
      alert(1, "node-near-cap", "watch", 99_012),
    ]);
    expect(first.map((k) => [k.kind, k.pd])).toEqual([
      ["node-removed", 99_011],
      ["stale", 99_011],
      ["node-near-cap", 99_012],
    ]);
    // A re-run: nothing new, a new kind in the same period is still recorded.
    const again = await recordHolderAlerts(conn.db, [
      alert(1, "node-removed", "critical", 99_011),
      alert(1, "recovered", "info", 99_011),
    ]);
    expect(again.map((k) => k.kind)).toEqual(["recovered"]);

    const read = await holderAlertsFor<{ facts: { dailyLoss: bigint } }>(conn.db, acc(1));
    expect(read.map((a) => [a.pd, a.kind])).toEqual([
      [99_012, "node-near-cap"],
      [99_011, "node-removed"],
      [99_011, "stale"],
      [99_011, "recovered"],
    ]);
    expect(read[1]?.payload).toEqual({
      id: `node-removed:${acc(1)}:99011`,
      kind: "node-removed",
      severity: "critical",
      accountId: acc(1),
      period: 99_011,
      title: "node-removed",
      facts: { nodeId: 7, dailyLoss: 123_456_789_012n },
    });
    expect(read[1]?.acknowledgedAt).toBeNull();
    expect(read[1]?.createdAt).toBeInstanceOf(Date);
    expect((await holderAlertsFor(conn.db, acc(1), { sincePd: 99_012 })).map((a) => a.kind)).toEqual([
      "node-near-cap",
    ]);
    expect(await holderAlertsFor(conn.db, acc(1), { limit: 2 })).toHaveLength(2);

    const id = read[1]?.id ?? 0n;
    const at = new Date("2026-12-06T10:00:00Z");
    expect(await acknowledgeHolderAlert(conn.db, acc(3), id, at)).toBe("not-found");
    expect(await acknowledgeHolderAlert(conn.db, acc(1), id, at)).toBe("acknowledged");
    expect(await acknowledgeHolderAlert(conn.db, acc(1), id, new Date())).toBe("already");
    const open = await holderAlertsFor(conn.db, acc(1), { unacknowledged: true });
    expect(open.map((a) => a.kind)).toEqual(["node-near-cap", "stale", "recovered"]);
    expect((await holderAlertsFor(conn.db, acc(1))).find((a) => a.id === id)?.acknowledgedAt).toEqual(at);
  });

  it("storeHolderAlertRun: alerts and state in one transaction, a re-run stores nothing new", async () => {
    const state = {
      accountId: acc(3),
      period: 99_020,
      nodeId: null,
      node: null,
      stale: null,
      lastAlerted: {},
    };
    const alerts: NewHolderAlert[] = [
      { accountId: acc(3), kind: "node-removed", severity: "critical", pd: 99_020, payload: { n: 1n } },
    ];
    const run = { accountId: acc(3), pd: 99_020, state, alerts };
    expect(await storeHolderAlertRun(conn.db, run)).toEqual({
      inserted: [expect.objectContaining({ accountId: acc(3), kind: "node-removed", pd: 99_020 })],
      stateSaved: true,
    });
    expect(await storeHolderAlertRun(conn.db, run)).toEqual({ inserted: [], stateSaved: true });
    await expect(
      storeHolderAlertRun(conn.db, {
        ...run,
        alerts: [
          {
            ...run.alerts[0],
            payload: null,
            kind: "stale",
            severity: "warning",
            pd: 99_020,
            accountId: acc(1),
          },
        ],
      }),
    ).rejects.toThrow(RangeError);
    expect(await holderAlertsFor(conn.db, acc(3))).toHaveLength(1);
  });
});
