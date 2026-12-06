import { and, desc, eq, inArray } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { NewProposalRow } from "../src/controls.ts";
import {
  assertEnabled,
  getControl,
  KillSwitchError,
  listControls,
  proposalCandidates,
  proposalsOpenOrFor,
  setControl,
  writeProposals,
} from "../src/controls.ts";
import { migrateDatabase } from "../src/migrate.ts";
import { auditLog, clients, consents, executions, operatorControls, proposals } from "../src/schema.ts";
import { createDb } from "../src/store.ts";

const ownerUrl = process.env["TEST_MIGRATION_DATABASE_URL"];
const appUrl = process.env["TEST_DATABASE_URL"];
// Account IDs no real client has; this file only touches these.
const A = "0.0.999100001";
const B = "0.0.999100002";
const C = "0.0.999100003";
const ACCOUNTS = [A, B, C];
const PD = 99_100;

const proposal = (accountId: string, pd: number, extra: Partial<NewProposalRow> = {}): NewProposalRow => ({
  id: `test-controls:${pd}:${accountId}`,
  pd,
  accountId,
  fromNode: 27,
  toNode: 3,
  stake: 9_007_199_254_740_993n,
  rFrom: 0n,
  rTo: 4967n,
  gainDay: 447_000n,
  forfeit: 0n,
  algo: "wf-v1",
  snapshotSha: "a".repeat(64),
  expiresAt: new Date(Date.UTC(1970, 0, 1) + pd * 86_400_000 + (23 * 3600 + 45 * 60) * 1000),
  ...extra,
});

describe.skipIf(!ownerUrl || !appUrl)("operator controls and proposal writes (live database)", () => {
  let conn: ReturnType<typeof createDb>;
  let saved: (typeof operatorControls.$inferSelect)[] = [];

  const cleanProposals = async () => {
    const ids = (
      await conn.db.select({ id: proposals.id }).from(proposals).where(inArray(proposals.accountId, ACCOUNTS))
    ).map((r) => r.id);
    if (ids.length > 0) await conn.db.delete(executions).where(inArray(executions.proposalId, ids));
    await conn.db.delete(proposals).where(inArray(proposals.accountId, ACCOUNTS));
    await conn.db.delete(consents).where(inArray(consents.accountId, ACCOUNTS));
    await conn.db.delete(clients).where(inArray(clients.accountId, ACCOUNTS));
  };

  beforeAll(async () => {
    await migrateDatabase(ownerUrl ?? "");
    conn = createDb(appUrl ?? "");
    saved = await conn.db.select().from(operatorControls);
    await cleanProposals();
  });
  afterAll(async () => {
    // Only fee_pulls is switched here: put it back exactly as it was (no row = never set).
    await conn.db.delete(operatorControls).where(eq(operatorControls.key, "fee_pulls"));
    const before = saved.find((s) => s.key === "fee_pulls");
    if (before) await conn.db.insert(operatorControls).values(before);
    await cleanProposals();
    await conn.close();
  });

  it("defaults to enabled when a switch was never set", async () => {
    await conn.db.delete(operatorControls).where(eq(operatorControls.key, "fee_pulls"));
    expect(await getControl(conn.db, "fee_pulls")).toEqual({
      key: "fee_pulls",
      enabled: true,
      reason: null,
      changedAt: null,
      changedBy: null,
    });
    await expect(assertEnabled(conn.db, "fee_pulls")).resolves.toBeUndefined();
    expect((await listControls(conn.db)).map((c) => c.key)).toEqual(["proposals", "fee_pulls"]);
  });

  it("switches off and on, audits both changes, and assertEnabled refuses while off", async () => {
    const t1 = new Date("2026-12-06T10:00:00.000Z");
    const off = await setControl(conn.db, "fee_pulls", {
      enabled: false,
      reason: "  test: allowance anomaly ",
      actor: "test-operator",
      now: t1,
    });
    expect(off).toEqual({
      key: "fee_pulls",
      enabled: false,
      reason: "test: allowance anomaly",
      changedAt: t1,
      changedBy: "test-operator",
    });
    expect(await getControl(conn.db, "fee_pulls")).toEqual(off);
    const err = await assertEnabled(conn.db, "fee_pulls").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(KillSwitchError);
    expect((err as KillSwitchError).key).toBe("fee_pulls");
    expect((err as Error).message).toContain("test: allowance anomaly");

    const t2 = new Date("2026-12-06T11:00:00.000Z");
    await setControl(conn.db, "fee_pulls", {
      enabled: true,
      reason: "test: resolved",
      actor: "test-operator",
      now: t2,
    });
    await expect(assertEnabled(conn.db, "fee_pulls")).resolves.toBeUndefined();

    const audit = await conn.db
      .select()
      .from(auditLog)
      .where(and(eq(auditLog.entity, "operator_control"), eq(auditLog.entityId, "fee_pulls")))
      .orderBy(desc(auditLog.id))
      .limit(2);
    expect(audit.map((a) => a.action)).toEqual(["enable", "disable"]);
    expect(audit[0]?.before).toMatchObject({ enabled: false, reason: "test: allowance anomaly" });
    expect(audit[0]?.after).toMatchObject({
      enabled: true,
      reason: "test: resolved",
      changedBy: "test-operator",
    });
    expect(audit[1]?.at).toEqual(t1);
  });

  it("refuses a change without a reason or an actor, and an unknown key", async () => {
    await expect(
      setControl(conn.db, "fee_pulls", { enabled: false, reason: " ", actor: "x" }),
    ).rejects.toThrow(/reason/);
    await expect(
      setControl(conn.db, "fee_pulls", { enabled: false, reason: "r", actor: "" }),
    ).rejects.toThrow(/actor/);
    await expect(
      setControl(conn.db, "everything" as "fee_pulls", { enabled: false, reason: "r", actor: "x" }),
    ).rejects.toThrow(/unknown control/);
    // The table itself only accepts the two keys.
    await expect(
      conn.db
        .insert(operatorControls)
        .values({ key: "other", enabled: false, reason: "r", changedAt: new Date(), changedBy: "x" }),
    ).rejects.toThrow();
  });

  it("lists clients with their latest consent and last confirmed move", async () => {
    await conn.db.insert(clients).values([
      { accountId: A, walletKind: "hashpack", status: "active" },
      { accountId: B, walletKind: "ledger", status: "paused" },
      { accountId: C, walletKind: "kabila", status: "onboarding" },
    ]);
    const consent = (accountId: string, termsVersion: string, ts: string, residency = "DE") => ({
      accountId,
      termsVersion,
      disclosureHash: "b".repeat(64),
      residencyDeclared: residency,
      signedChallenge: "sig",
      ts: new Date(ts),
    });
    await conn.db
      .insert(consents)
      .values([
        consent(A, "old-terms", "2026-11-01T00:00:00Z", "FR"),
        consent(A, "draft-2026-12-06", "2026-12-06T00:00:00Z"),
        consent(B, "draft-2026-12-06", "2026-12-06T00:00:00Z"),
        consent(C, "old-terms", "2026-11-01T00:00:00Z", "NG"),
      ]);
    const old = proposal(A, PD - 40, { state: "executed" });
    await conn.db.insert(proposals).values(old);
    await conn.db
      .insert(executions)
      .values({ proposalId: old.id, txId: "t", result: "SUCCESS", path: "direct", confirmedPd: PD - 40 });

    const rows = (await proposalCandidates(conn.db)).filter((r) => ACCOUNTS.includes(r.accountId));
    expect(rows).toEqual([
      expect.objectContaining({
        accountId: A,
        status: "active",
        termsVersion: "draft-2026-12-06",
        residencyDeclared: "DE",
        lastMovePeriod: PD - 40,
      }),
      expect.objectContaining({
        accountId: C,
        status: "onboarding",
        termsVersion: "old-terms",
        lastMovePeriod: null,
      }),
    ]);
  });

  it("writes proposals once per (client, period), never two open per client, and expires stale ones", async () => {
    const now = new Date(Date.UTC(1970, 0, 1) + PD * 86_400_000 + 3600_000);
    // An open proposal from yesterday, already past its expiry.
    const yesterday = proposal(C, PD - 1);
    await conn.db.insert(proposals).values(yesterday);

    const first = await writeProposals(conn.db, [proposal(A, PD), proposal(C, PD)], { now, actor: "test" });
    expect(first.inserted.sort()).toEqual([proposal(A, PD).id, proposal(C, PD).id].sort());
    expect(first.expired).toEqual([yesterday.id]);

    const again = await writeProposals(conn.db, [proposal(A, PD, { toNode: 4 })], { now, actor: "test" });
    expect(again).toEqual({ inserted: [], existing: [proposal(A, PD).id], expired: [] });

    // A's proposal for PD is open and not yet expired: another open one for A is refused.
    const next = await writeProposals(conn.db, [proposal(A, PD + 1)], { now, actor: "test" });
    expect(next).toEqual({ inserted: [], existing: [proposal(A, PD + 1).id], expired: [] });

    const rows = (await proposalsOpenOrFor(conn.db, PD)).filter((r) => ACCOUNTS.includes(r.accountId));
    expect(rows.map((r) => [r.pd, r.accountId, r.state, r.toNode])).toEqual([
      [PD, A, "open", 3],
      [PD, C, "open", 3],
    ]);
    expect(rows[0]?.stake).toBe(9_007_199_254_740_993n);
    const [old] = await conn.db.select().from(proposals).where(eq(proposals.id, yesterday.id));
    expect(old?.state).toBe("expired");

    const audit = await conn.db
      .select()
      .from(auditLog)
      .where(and(eq(auditLog.entity, "proposal"), eq(auditLog.entityId, proposal(A, PD).id)))
      .orderBy(desc(auditLog.id))
      .limit(1);
    expect(audit[0]).toMatchObject({ action: "create", actor: "test" });
    expect(audit[0]?.after).toMatchObject({ stake: "9007199254740993", state: "open" });
  });
});
