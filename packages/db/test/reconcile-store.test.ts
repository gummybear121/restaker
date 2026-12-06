import { inArray, like } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { migrateDatabase } from "../src/migrate.ts";
import { closeProposal, getExecution, listOpenProposals } from "../src/reconcile-store.ts";
import { auditLog, clients, executions, ledgerOutbox, proposals } from "../src/schema.ts";
import { createDb } from "../src/store.ts";

const ownerUrl = process.env["TEST_MIGRATION_DATABASE_URL"];
const appUrl = process.env["TEST_DATABASE_URL"];
const PREFIX = "test-rcs:";
const ACCOUNTS = ["0.0.99990101", "0.0.99990102", "0.0.99990103"];
const PD = 99980;
const day = (pd: number) => new Date(pd * 86_400_000);
const closeOf = (pd: number) => new Date(day(pd).getTime() + (23 * 60 + 45) * 60_000);

const proposalRow = (id: string, accountId: string, pd: number, state: "open" | "signed" | "expired") => ({
  id: `${PREFIX}${id}`,
  pd,
  accountId,
  fromNode: 27,
  toNode: 5,
  stake: 9_007_199_254_740_993n,
  rFrom: 0n,
  rTo: 1_000n,
  gainDay: 10n,
  forfeit: 5n,
  algo: "wf-v1.0.0",
  snapshotSha: "ab".repeat(32),
  state,
  expiresAt: closeOf(pd),
});

describe.skipIf(!ownerUrl || !appUrl)("reconcile store (live database)", () => {
  let conn: ReturnType<typeof createDb>;
  let owner: ReturnType<typeof createDb>;
  const clean = async () => {
    await conn.db.delete(executions).where(like(executions.proposalId, `${PREFIX}%`));
    await conn.db.delete(ledgerOutbox).where(like(ledgerOutbox.msgId, `move_executed:${PREFIX}%`));
    await conn.db.delete(proposals).where(like(proposals.id, `${PREFIX}%`));
    await conn.db.delete(clients).where(inArray(clients.accountId, ACCOUNTS));
    // audit_log is insert-only for the app role; the owner removes the test rows.
    await owner.db.delete(auditLog).where(like(auditLog.entityId, `${PREFIX}%`));
  };

  beforeAll(async () => {
    await migrateDatabase(ownerUrl ?? "");
    conn = createDb(appUrl ?? "");
    owner = createDb(ownerUrl ?? "");
    await clean();
    await conn.db.insert(clients).values([
      { accountId: ACCOUNTS[0] ?? "", walletKind: "hashpack", optHashInLedger: false },
      { accountId: ACCOUNTS[1] ?? "", walletKind: "ledger" },
      { accountId: ACCOUNTS[2] ?? "", walletKind: "kabila", optHashInLedger: false },
    ]);
    await conn.db
      .insert(proposals)
      .values([
        proposalRow("a", ACCOUNTS[0] ?? "", PD, "open"),
        proposalRow("b", ACCOUNTS[1] ?? "", PD + 1, "signed"),
        proposalRow("c", ACCOUNTS[2] ?? "", PD, "expired"),
        proposalRow("d", ACCOUNTS[2] ?? "", PD + 2, "open"),
      ]);
  });
  afterAll(async () => {
    await clean();
    await conn.close();
    await owner.close();
  });

  const mine = async (opts?: Parameters<typeof listOpenProposals>[1]) =>
    (await listOpenProposals(conn.db, opts)).filter((p) => p.id.startsWith(PREFIX));

  it("lists open and signed proposals with the holder's ledger choice, oldest period first", async () => {
    expect(await mine()).toEqual([
      {
        id: `${PREFIX}a`,
        pd: PD,
        accountId: ACCOUNTS[0],
        fromNode: 27,
        toNode: 5,
        state: "open",
        expiresAt: closeOf(PD),
        optHashInLedger: false,
      },
      expect.objectContaining({ id: `${PREFIX}b`, state: "signed", optHashInLedger: true }),
      expect.objectContaining({ id: `${PREFIX}d`, state: "open" }),
    ]);
  });

  it("lists only the proposals expiring by a time", async () => {
    expect((await mine({ expiringBefore: closeOf(PD + 1) })).map((p) => p.id)).toEqual([
      `${PREFIX}a`,
      `${PREFIX}b`,
    ]);
    expect(await mine({ expiringBefore: new Date(closeOf(PD).getTime() - 1) })).toEqual([]);
  });

  it("closes an executed proposal with its execution, ledger message and audit entry, once", async () => {
    const close = {
      proposalId: `${PREFIX}a`,
      state: "executed" as const,
      execution: {
        txId: "0.0.99990101-1796428800-000000000",
        result: "SUCCESS",
        confirmedPd: PD,
        path: "manual" as const,
      },
      ledger: { msgId: `move_executed:${PREFIX}a`, payload: '{"t":"move_executed"}' },
      audit: { actor: "test", detail: { memo: "none" } },
    };
    expect(await closeProposal(conn.db, close)).toBe("closed");
    expect(await closeProposal(conn.db, close)).toBe("already-closed");
    expect(await getExecution(conn.db, `${PREFIX}a`)).toEqual(close.execution);
    const outbox = await conn.db
      .select()
      .from(ledgerOutbox)
      .where(like(ledgerOutbox.msgId, `%${PREFIX}a`));
    expect(outbox).toMatchObject([
      { msgId: close.ledger.msgId, payload: close.ledger.payload, state: "pending" },
    ]);
    const audit = await conn.db
      .select()
      .from(auditLog)
      .where(like(auditLog.entityId, `${PREFIX}a`));
    expect(audit).toMatchObject([
      {
        actor: "test",
        entity: "proposal",
        action: "reconcile:executed",
        before: { state: "open" },
        after: { state: "executed", memo: "none", execution: { path: "manual", confirmedPd: PD } },
      },
    ]);
    expect((await mine()).map((p) => p.id)).not.toContain(`${PREFIX}a`);
  });

  it("writes nothing when the outbox holds a different payload under the message id", async () => {
    await conn.db.insert(ledgerOutbox).values({ msgId: `move_executed:${PREFIX}b`, payload: "other" });
    const r = await closeProposal(conn.db, {
      proposalId: `${PREFIX}b`,
      state: "executed",
      execution: { txId: "0.0.1-1-1", result: "SUCCESS", confirmedPd: PD, path: "direct" },
      ledger: { msgId: `move_executed:${PREFIX}b`, payload: "mine" },
      audit: { actor: "test" },
    });
    expect(r).toBe("ledger-conflict");
    expect(await getExecution(conn.db, `${PREFIX}b`)).toBeUndefined();
    expect((await mine()).find((p) => p.id === `${PREFIX}b`)?.state).toBe("signed");
  });

  it("records a failed attempt without a confirmed period, and refuses closed or unknown proposals", async () => {
    const failed = {
      txId: "0.0.99990103-1-0",
      result: "INVALID_SIGNATURE",
      confirmedPd: null,
      path: "direct" as const,
    };
    expect(
      await closeProposal(conn.db, {
        proposalId: `${PREFIX}d`,
        state: "failed",
        execution: failed,
        audit: { actor: "test" },
      }),
    ).toBe("closed");
    expect(await getExecution(conn.db, `${PREFIX}d`)).toEqual(failed);
    expect(
      await closeProposal(conn.db, { proposalId: `${PREFIX}c`, state: "expired", audit: { actor: "test" } }),
    ).toBe("already-closed");
    expect(
      await closeProposal(conn.db, { proposalId: `${PREFIX}zz`, state: "expired", audit: { actor: "test" } }),
    ).toBe("not-found");
  });
});
