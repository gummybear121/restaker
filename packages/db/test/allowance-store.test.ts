import { and, eq, inArray, like } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  allowanceWatchClients,
  nextFees,
  recordAllowanceChange,
  recordAllowanceSeen,
  type AllowanceChange,
} from "../src/allowance-store.ts";
import { migrateDatabase } from "../src/migrate.ts";
import { auditLog, clients, feeAssessments, feeCollections, ledgerOutbox } from "../src/schema.ts";
import { createDb } from "../src/store.ts";

const ownerUrl = process.env["TEST_MIGRATION_DATABASE_URL"];
const appUrl = process.env["TEST_DATABASE_URL"];

/** Test-only IDs: accounts 0.0.7790000x, far-future periods. */
const ACC = "0.0.7790000";
const acc = (n: number) => `${ACC}${n}`;
const tx = (n: number, seconds = 8_639_000_000) => `${acc(n)}-${seconds}-000000001`;

const change = (n: number, over: Partial<AllowanceChange> = {}): AllowanceChange => {
  const t = over.tx ?? tx(n);
  return {
    accountId: acc(n),
    before: null,
    cap: 500_000_000n,
    state: "granted",
    tx: t,
    consensusTimestamp: "8639000009.000000001",
    remaining: 500_000_000n,
    ledger: {
      msgId: `allowance:${t}`,
      payload: `{"id":"allowance:${t}","cap":"${over.cap ?? 500_000_000n}"}`,
    },
    actor: "test:allowance-store",
    ...over,
  };
};

describe.skipIf(!ownerUrl || !appUrl)("allowance store (live database)", () => {
  let conn: ReturnType<typeof createDb>;
  let owner: ReturnType<typeof createDb>;
  const clean = async () => {
    // audit_log is insert-only for the app role; the owner removes the test rows.
    await owner.db.delete(auditLog).where(like(auditLog.entityId, `${ACC}%`));
    await conn.db.delete(ledgerOutbox).where(like(ledgerOutbox.msgId, `allowance:${ACC}%`));
    const asm = conn.db
      .select({ id: feeAssessments.id })
      .from(feeAssessments)
      .where(like(feeAssessments.accountId, `${ACC}%`));
    await conn.db.delete(feeCollections).where(inArray(feeCollections.assessmentId, asm));
    await conn.db.delete(feeAssessments).where(like(feeAssessments.accountId, `${ACC}%`));
    await conn.db.delete(clients).where(like(clients.accountId, `${ACC}%`));
  };
  const capOf = async (n: number) =>
    (
      await conn.db
        .select({ cap: clients.allowanceCap })
        .from(clients)
        .where(eq(clients.accountId, acc(n)))
    )[0]?.cap;
  const audits = (n: number) =>
    owner.db
      .select({
        action: auditLog.action,
        actor: auditLog.actor,
        before: auditLog.before,
        after: auditLog.after,
      })
      .from(auditLog)
      .where(and(eq(auditLog.entity, "client"), eq(auditLog.entityId, acc(n))));
  const mine = async () => (await allowanceWatchClients(conn.db)).filter((r) => r.accountId.startsWith(ACC));

  beforeAll(async () => {
    await migrateDatabase(ownerUrl ?? "");
    conn = createDb(appUrl ?? "");
    owner = createDb(ownerUrl ?? "");
    await clean();
    await conn.db.insert(clients).values([
      { accountId: acc(1), tier: "paid", walletKind: "hashpack", status: "active" },
      {
        accountId: acc(2),
        tier: "paid",
        walletKind: "kabila",
        status: "paused",
        allowanceCap: 7n,
        optHashInLedger: false,
      },
      // Ledger holders pay by invoice: not watched unless a cap was recorded.
      { accountId: acc(3), tier: "paid", walletKind: "ledger", status: "active" },
      // Free tier and offboarded: watched only while a live cap is recorded.
      { accountId: acc(4), tier: "free", walletKind: "hashpack", status: "active", allowanceCap: 100n },
      { accountId: acc(5), tier: "paid", walletKind: "hashpack", status: "offboarded", allowanceCap: 0n },
      { accountId: acc(6), tier: "paid", walletKind: "dropp", status: "offboarded", allowanceCap: 9n },
      { accountId: acc(7), tier: "free", walletKind: "hashpack", status: "active" },
    ]);
  });
  afterAll(async () => {
    await clean();
    await conn.close();
    await owner.close();
  });

  it("lists the clients to watch with their stored cap and ledger choice", async () => {
    expect(await mine()).toEqual([
      {
        accountId: acc(1),
        tier: "paid",
        walletKind: "hashpack",
        status: "active",
        allowanceCap: null,
        optHashInLedger: true,
      },
      {
        accountId: acc(2),
        tier: "paid",
        walletKind: "kabila",
        status: "paused",
        allowanceCap: 7n,
        optHashInLedger: false,
      },
      {
        accountId: acc(4),
        tier: "free",
        walletKind: "hashpack",
        status: "active",
        allowanceCap: 100n,
        optHashInLedger: true,
      },
      {
        accountId: acc(6),
        tier: "paid",
        walletKind: "dropp",
        status: "offboarded",
        allowanceCap: 9n,
        optHashInLedger: true,
      },
    ]);
  });

  it("next fee: the latest assessment with a positive fee and no successful collection", async () => {
    const asm = (n: number, month: number, fee: bigint) => ({
      id: `fee_assessed:${acc(n)}:9${String(month).padStart(3, "0")}-01`,
      accountId: acc(n),
      pdFrom: 99_000 + month * 30,
      pdTo: 99_000 + month * 30 + 29,
      extra: fee * 7n,
      forfeitNet: 0n,
      fee,
      basisHashes: [],
    });
    await conn.db.insert(feeAssessments).values([
      asm(1, 1, 1_000n), // paid
      asm(1, 2, 2_000n), // pending pull: still unpaid
      asm(1, 3, 0n), // nothing to pay
      asm(2, 1, 3_000n), // failed pull: unpaid
      asm(4, 1, 4_000n), // paid by invoice
    ]);
    await conn.db.insert(feeCollections).values([
      {
        assessmentId: asm(1, 1, 0n).id,
        txId: tx(91),
        amount: 1_000n,
        method: "allowance",
        result: "SUCCESS",
      },
      {
        assessmentId: asm(1, 2, 0n).id,
        txId: tx(92),
        amount: 2_000n,
        method: "allowance",
        result: "PENDING",
      },
      {
        assessmentId: asm(2, 1, 0n).id,
        txId: tx(93),
        amount: 0n,
        method: "allowance",
        result: "INSUFFICIENT_ACCOUNT_BALANCE",
      },
      { assessmentId: asm(4, 1, 0n).id, txId: tx(94), amount: 4_000n, method: "invoice", result: "SUCCESS" },
    ]);
    const fees = await nextFees(conn.db, [acc(1), acc(2), acc(4), acc(7)]);
    expect(fees).toEqual(
      new Map([
        [acc(1), { assessmentId: asm(1, 2, 0n).id, fee: 2_000n, pdTo: 99_089 }],
        [acc(2), { assessmentId: asm(2, 1, 0n).id, fee: 3_000n, pdTo: 99_059 }],
      ]),
    );
    expect(await nextFees(conn.db, [])).toEqual(new Map());
  });

  it("records a change with its message and audit row in one transaction, idempotent on the message", async () => {
    const c = change(1);
    expect(await recordAllowanceChange(conn.db, c)).toBe("recorded");
    expect(await capOf(1)).toBe(500_000_000n);
    const [queued] = await conn.db.select().from(ledgerOutbox).where(eq(ledgerOutbox.msgId, c.ledger.msgId));
    expect(queued).toMatchObject({ payload: c.ledger.payload, state: "pending" });
    expect(await audits(1)).toEqual([
      {
        action: "allowance:granted",
        actor: "test:allowance-store",
        before: { allowanceCap: null },
        after: {
          allowanceCap: "500000000",
          state: "granted",
          tx: c.tx,
          consensusTimestamp: "8639000009.000000001",
          remaining: "500000000",
          ledgerMsgId: c.ledger.msgId,
        },
      },
    ]);
    // A re-run of the same change: nothing written twice.
    expect(await recordAllowanceChange(conn.db, c)).toBe("duplicate");
    expect(await audits(1)).toHaveLength(1);
  });

  it("refuses a change whose stored cap moved, and a message id holding another payload", async () => {
    expect(await recordAllowanceChange(conn.db, change(2, { before: 8n, state: "changed" }))).toBe("stale");
    expect(await capOf(2)).toBe(7n);
    const first = change(2, { before: 7n, cap: 20n, state: "changed" });
    expect(await recordAllowanceChange(conn.db, first)).toBe("recorded");
    expect(
      await recordAllowanceChange(conn.db, {
        ...first,
        before: 20n,
        ledger: { ...first.ledger, payload: "{}" },
      }),
    ).toBe("ledger-conflict");
    expect(await capOf(2)).toBe(20n);
    expect(await recordAllowanceChange(conn.db, change(99))).toBe("not-found");
  });

  it("records a revocation as cap 0, which then stops the watch for a non-paid holder", async () => {
    await expect(
      recordAllowanceChange(
        conn.db,
        change(4, { before: 100n, cap: 5n, state: "revoked", tx: tx(4, 8_639_000_100) }),
      ),
    ).rejects.toThrow(RangeError);
    const revoke = change(4, {
      before: 100n,
      cap: 0n,
      state: "revoked",
      remaining: 0n,
      tx: tx(4, 8_639_000_100),
    });
    expect(await recordAllowanceChange(conn.db, revoke)).toBe("recorded");
    expect(await capOf(4)).toBe(0n);
    expect((await mine()).map((r) => r.accountId)).not.toContain(acc(4));
    expect(await audits(4)).toEqual([expect.objectContaining({ action: "allowance:revoked" })]);
  });

  it("stores the remaining allowance and its read time on every observation, never going back", async () => {
    const seenOf = async (n: number) =>
      (
        await conn.db
          .select({
            remaining: clients.allowanceRemaining,
            seenAt: clients.allowanceSeenAt,
            cap: clients.allowanceCap,
          })
          .from(clients)
          .where(eq(clients.accountId, acc(n)))
      )[0];
    expect(await seenOf(7)).toEqual({ remaining: null, seenAt: null, cap: null });
    const t1 = new Date("2026-12-06T09:00:00Z");
    const t2 = new Date("2026-12-06T10:00:00Z");
    expect(await recordAllowanceSeen(conn.db, { accountId: acc(7), remaining: 300n, seenAt: t1 })).toBe(
      "recorded",
    );
    // The same cap an hour later, less left: written again; the cap and the audit log are untouched.
    expect(await recordAllowanceSeen(conn.db, { accountId: acc(7), remaining: 120n, seenAt: t2 })).toBe(
      "recorded",
    );
    expect(await seenOf(7)).toEqual({ remaining: 120n, seenAt: t2, cap: null });
    expect(await recordAllowanceSeen(conn.db, { accountId: acc(7), remaining: 300n, seenAt: t1 })).toBe(
      "older",
    );
    expect(await seenOf(7)).toEqual({ remaining: 120n, seenAt: t2, cap: null });
    expect(await recordAllowanceSeen(conn.db, { accountId: acc(99), remaining: 0n, seenAt: t2 })).toBe(
      "not-found",
    );
    await expect(
      recordAllowanceSeen(conn.db, { accountId: acc(7), remaining: -1n, seenAt: t2 }),
    ).rejects.toThrow(RangeError);
    expect(await audits(7)).toEqual([]);
  });

  it("serialises two watchers recording the same change: one records, the other sees its message", async () => {
    const c = change(6, { before: 9n, cap: 0n, state: "revoked", remaining: 0n });
    const results = await Promise.all([recordAllowanceChange(conn.db, c), recordAllowanceChange(conn.db, c)]);
    expect(results.sort()).toEqual(["duplicate", "recorded"]);
    expect(await audits(6)).toHaveLength(1);
    expect(await capOf(6)).toBe(0n);
  });
});
