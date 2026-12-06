import { eq, inArray, like, or } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  dropFeePull,
  FEE_PULL_PENDING,
  feeAssessmentForMonth,
  feeClients,
  feeTxSeconds,
  getFeeAssessment,
  getFeeCollection,
  lastFeePullAt,
  markFeePullConfirmed,
  markFeePullFailed,
  openFeeInvoices,
  pendingFeePulls,
  recordFeeAssessment,
  recordFeeInvoicePayment,
  recordFeePull,
  type FeeAssessmentRow,
} from "../src/fee-store.ts";
import { migrateDatabase } from "../src/migrate.ts";
import {
  clients,
  costs,
  executions,
  feeAssessments,
  feeCollections,
  ledgerOutbox,
  proposals,
} from "../src/schema.ts";
import { createDb } from "../src/store.ts";

const ownerUrl = process.env["TEST_MIGRATION_DATABASE_URL"];
const appUrl = process.env["TEST_DATABASE_URL"];

/** Test-only IDs: accounts 0.0.7780000x, agent 0.0.778000999, far-future periods. */
const ACC = "0.0.7780000";
const AGENT = "0.0.778000999";
const MONTH = { from: 99_960, to: 99_989 };
const NEXT = { from: 99_990, to: 100_019 };
const WINDOW = 30;
const DAY = 86_400;
/** A pull transaction ID whose valid start is `day` periods after the month's first period. */
const pullTx = (day: number, nanos = 0) =>
  `${AGENT}-${(MONTH.from + day) * DAY + 10_800}-${String(nanos).padStart(9, "0")}`;
const SHA = (n: number) => n.toString(16).padStart(64, "0");

const assessment = (n: number, over: Partial<FeeAssessmentRow> = {}): FeeAssessmentRow => ({
  id: `fee_assessed:${ACC}${n}:2243-09`,
  accountId: `${ACC}${n}`,
  pdFrom: MONTH.from,
  pdTo: MONTH.to,
  extra: 160_000_000_000n,
  forfeitNet: 1_000_000n,
  fee: 23_999_850_000n,
  basisHashes: [SHA(1), SHA(2)],
  ...over,
});
const ledger = (row: FeeAssessmentRow, payload = `{"id":"${row.id}"}`) => ({ msgId: row.id, payload });

describe("feeTxSeconds", () => {
  it("is the valid start of a mirror-form transaction ID", () => {
    expect(feeTxSeconds("0.0.1063982-1794938974-167742207")).toBe(1794938974);
    expect(() => feeTxSeconds("0.0.1@1794938974.167742207")).toThrow(/mirror transaction ID/);
  });
});

describe.skipIf(!ownerUrl || !appUrl)("fee store (live database)", () => {
  let conn: ReturnType<typeof createDb>;
  const mine = like(clients.accountId, `${ACC}%`);
  const clean = async () => {
    const asm = conn.db
      .select({ id: feeAssessments.id })
      .from(feeAssessments)
      .where(like(feeAssessments.accountId, `${ACC}%`));
    await conn.db.delete(feeCollections).where(inArray(feeCollections.assessmentId, asm));
    await conn.db.delete(feeAssessments).where(like(feeAssessments.accountId, `${ACC}%`));
    await conn.db
      .delete(ledgerOutbox)
      .where(
        or(
          like(ledgerOutbox.msgId, `fee_assessed:${ACC}%`),
          like(ledgerOutbox.msgId, `fee_collected:${AGENT}-%`),
          like(ledgerOutbox.msgId, `fee_collected:${ACC}%`),
        ),
      );
    await conn.db.delete(costs).where(like(costs.id, `hedera_fee:${AGENT}-%`));
    const props = conn.db
      .select({ id: proposals.id })
      .from(proposals)
      .where(like(proposals.accountId, `${ACC}%`));
    await conn.db.delete(executions).where(inArray(executions.proposalId, props));
    await conn.db.delete(proposals).where(like(proposals.accountId, `${ACC}%`));
    await conn.db.delete(clients).where(mine);
  };
  const client = (n: number, over: Partial<typeof clients.$inferInsert> = {}) => ({
    accountId: `${ACC}${n}`,
    tier: "paid" as const,
    walletKind: "hashpack" as const,
    optHashInLedger: false,
    status: "active" as const,
    allowanceCap: 300_000_000_000n,
    ...over,
  });
  const move = async (n: number, pd: number, result = "SUCCESS") => {
    const id = `${pd}:${ACC}${n}`;
    await conn.db.insert(proposals).values({
      id,
      pd,
      accountId: `${ACC}${n}`,
      fromNode: 8,
      toNode: 20,
      stake: 100_000_000_000_000n,
      rFrom: 0n,
      rTo: 5_000n,
      gainDay: 5_000_000_000n,
      forfeit: 0n,
      algo: "wf-v1.0.0",
      snapshotSha: SHA(9),
      state: "executed",
      expiresAt: new Date(pd * DAY * 1000),
    });
    await conn.db.insert(executions).values({
      proposalId: id,
      txId: `${ACC}${n}-${pd * DAY}-000000000`,
      result,
      confirmedPd: pd,
      path: "direct",
    });
  };

  beforeAll(async () => {
    await migrateDatabase(ownerUrl ?? "");
    conn = createDb(appUrl ?? "");
    await clean();
    await conn.db
      .insert(clients)
      .values([
        client(1),
        client(2),
        client(3, { walletKind: "ledger", optHashInLedger: true }),
        client(4, { tier: "free" }),
        client(5, { status: "offboarded" }),
        client(6),
      ]);
    await move(1, MONTH.from - 40);
    await move(1, MONTH.from - 5); // the latest move wins
    await move(2, MONTH.from - 3, "INSUFFICIENT_PAYER_BALANCE"); // a failed attempt is no move
  });
  afterAll(async () => {
    await clean();
    await conn.close();
  });

  it("lists paid, active or paused clients with their latest confirmed move", async () => {
    const rows = (await feeClients(conn.db)).filter((r) => r.accountId.startsWith(ACC));
    expect(rows.map((r) => r.accountId)).toEqual([`${ACC}1`, `${ACC}2`, `${ACC}3`, `${ACC}6`]);
    expect(rows[0]?.move).toEqual({
      proposalId: `${MONTH.from - 5}:${ACC}1`,
      fromNode: 8,
      toNode: 20,
      confirmedPd: MONTH.from - 5,
      stake: 100_000_000_000_000n,
      rFrom: 0n,
      rTo: 5_000n,
    });
    expect(rows[1]?.move).toBeNull();
    expect(rows[2]).toMatchObject({ walletKind: "ledger", optHashInLedger: true, move: null });
  });

  it("stores one assessment per holder and month, with its message, idempotently", async () => {
    const row = assessment(1);
    expect(await recordFeeAssessment(conn.db, row, ledger(row), MONTH)).toBe("recorded");
    expect(await recordFeeAssessment(conn.db, row, ledger(row, "a later ts"), MONTH)).toBe("duplicate");
    expect(await getFeeAssessment(conn.db, row.id)).toEqual(row);
    const [msg] = await conn.db.select().from(ledgerOutbox).where(eq(ledgerOutbox.msgId, row.id));
    expect(msg).toMatchObject({ payload: `{"id":"${row.id}"}`, state: "pending" });
    // Same id, other values: refused, the stored row stays.
    expect(await recordFeeAssessment(conn.db, { ...row, fee: 1n }, ledger(row), MONTH)).toBe("conflict");
    const reordered = { ...row, basisHashes: [SHA(2), SHA(1)] };
    expect(await recordFeeAssessment(conn.db, reordered, ledger(row), MONTH)).toBe("conflict");
    // A second id for the same account and month (the holder's ledger name changed): refused.
    const renamed = { ...row, id: `fee_assessed:h:${"a".repeat(32)}:2243-09` };
    expect(await recordFeeAssessment(conn.db, renamed, ledger(renamed), MONTH)).toBe("month-assessed");
    expect(await feeAssessmentForMonth(conn.db, row.accountId, MONTH)).toEqual(row);
    expect(await feeAssessmentForMonth(conn.db, row.accountId, NEXT)).toBeUndefined();
  });

  it("writes nothing when the outbox already holds another payload under the message id", async () => {
    const row = assessment(6, { id: `fee_assessed:${ACC}6:2243-09` });
    await conn.db.insert(ledgerOutbox).values({ msgId: row.id, payload: "something else" });
    expect(await recordFeeAssessment(conn.db, row, ledger(row), MONTH)).toBe("ledger-conflict");
    expect(await getFeeAssessment(conn.db, row.id)).toBeUndefined();
    await conn.db.delete(ledgerOutbox).where(eq(ledgerOutbox.msgId, row.id));
  });

  it("refuses an assessment outside its month or with a mismatched message id", async () => {
    const row = assessment(2);
    await expect(recordFeeAssessment(conn.db, row, ledger(row), NEXT)).rejects.toThrow(/not inside/);
    await expect(recordFeeAssessment(conn.db, row, { msgId: "x", payload: "{}" }, MONTH)).rejects.toThrow(
      /not the assessment id/,
    );
  });

  it("records a pull only within the spend limit: assessed fee, one per assessment, one per 30 days", async () => {
    const row = assessment(1);
    const pull = { assessmentId: row.id, accountId: row.accountId, txId: pullTx(31), amount: row.fee };
    expect(await recordFeePull(conn.db, { ...pull, amount: row.fee + 1n }, WINDOW)).toBe("over-assessed");
    expect(await recordFeePull(conn.db, { ...pull, amount: 0n }, WINDOW)).toBe("over-assessed");
    expect(await recordFeePull(conn.db, { ...pull, accountId: `${ACC}2` }, WINDOW)).toBe("no-assessment");
    expect(await recordFeePull(conn.db, { ...pull, assessmentId: "nope" }, WINDOW)).toBe("no-assessment");
    expect(await lastFeePullAt(conn.db, row.accountId)).toBeUndefined();
    expect(await recordFeePull(conn.db, pull, WINDOW)).toBe("recorded");
    expect(await recordFeePull(conn.db, pull, WINDOW)).toBe("duplicate");
    expect(await recordFeePull(conn.db, { ...pull, txId: pullTx(31, 1) }, WINDOW)).toBe("already-collected");
    expect(await lastFeePullAt(conn.db, row.accountId)).toBe(feeTxSeconds(pull.txId));
    expect(await getFeeCollection(conn.db, row.id)).toMatchObject({
      result: FEE_PULL_PENDING,
      method: "allowance",
    });

    // Next month's assessment: within 30 days of the last pull it is refused, after it is allowed.
    const next = assessment(1, { id: `fee_assessed:${ACC}1:2243-10`, pdFrom: NEXT.from, pdTo: NEXT.to });
    expect(await recordFeeAssessment(conn.db, next, ledger(next), NEXT)).toBe("recorded");
    const again = { assessmentId: next.id, accountId: next.accountId, amount: next.fee };
    expect(await recordFeePull(conn.db, { ...again, txId: pullTx(60) }, WINDOW)).toBe("within-window");
    expect(await recordFeePull(conn.db, { ...again, txId: pullTx(61, 5) }, WINDOW)).toBe("recorded");
    expect(await dropFeePull(conn.db, pullTx(61, 5))).toBe(true);
    expect(await dropFeePull(conn.db, pullTx(61, 5))).toBe(false);
  });

  it("serialises concurrent pulls for one account: exactly one is recorded", async () => {
    const row = assessment(6, { id: `fee_assessed:${ACC}6:2243-09` });
    expect(await recordFeeAssessment(conn.db, row, ledger(row), MONTH)).toBe("recorded");
    const results = await Promise.all(
      [1, 2, 3, 4].map((i) =>
        recordFeePull(
          conn.db,
          { assessmentId: row.id, accountId: row.accountId, txId: pullTx(31, i), amount: row.fee },
          WINDOW,
        ),
      ),
    );
    expect(results.filter((r) => r === "recorded")).toHaveLength(1);
    expect(results.filter((r) => r === "already-collected")).toHaveLength(3);
  });

  it("confirms a pull with its cost and fee_collected message, once", async () => {
    const tx = pullTx(31);
    expect((await pendingFeePulls(conn.db, 10_000)).filter((p) => p.txId === tx)).toEqual([
      {
        assessmentId: assessment(1).id,
        accountId: `${ACC}1`,
        txId: tx,
        amount: assessment(1).fee,
        optHashInLedger: false,
      },
    ]);
    const msg = { msgId: `fee_collected:${tx}`, payload: "{}" };
    const fee = { amount: 224_131n, pd: MONTH.to + 2 };
    // Never more than was recorded.
    expect(await markFeePullConfirmed(conn.db, tx, assessment(1).fee + 1n, fee, msg)).toBe("not-pending");
    expect(await markFeePullConfirmed(conn.db, tx, assessment(1).fee, fee, msg)).toBe("marked");
    expect(await markFeePullConfirmed(conn.db, tx, assessment(1).fee, fee, msg)).toBe("not-pending");
    expect(await getFeeCollection(conn.db, assessment(1).id)).toMatchObject({ result: "SUCCESS", txId: tx });
    const [c] = await conn.db.select().from(costs).where(eq(costs.txId, tx));
    expect(c).toMatchObject({ kind: "hedera_fee", amount: 224_131n, currency: "tinybar", pd: MONTH.to + 2 });
    const [m] = await conn.db.select().from(ledgerOutbox).where(eq(ledgerOutbox.msgId, msg.msgId));
    expect(m?.payload).toBe("{}");
    // The confirmed pull still blocks the window.
    expect(await lastFeePullAt(conn.db, `${ACC}1`)).toBe(feeTxSeconds(tx));
  });

  it("keeps a failed pull (amount 0, its result) and books its cost; it is never pending again", async () => {
    const row = assessment(6, { id: `fee_assessed:${ACC}6:2243-09` });
    const [col] = await conn.db.select().from(feeCollections).where(eq(feeCollections.assessmentId, row.id));
    if (!col) throw new Error("no pull recorded");
    const fee = { amount: 100_000n, pd: MONTH.to + 1 };
    await expect(markFeePullFailed(conn.db, col.txId, "SUCCESS", fee)).rejects.toThrow(/not a failure/);
    expect(await markFeePullFailed(conn.db, col.txId, "AMOUNT_EXCEEDS_ALLOWANCE", fee)).toBe(true);
    expect(await markFeePullFailed(conn.db, col.txId, "AMOUNT_EXCEEDS_ALLOWANCE", fee)).toBe(false);
    expect(await getFeeCollection(conn.db, row.id)).toMatchObject({
      result: "AMOUNT_EXCEEDS_ALLOWANCE",
      amount: 0n,
    });
    expect(await conn.db.select().from(costs).where(eq(costs.txId, col.txId))).toHaveLength(1);
    expect(await dropFeePull(conn.db, col.txId)).toBe(false);
  });

  it("lists open Ledger invoices and records a payment once, never above the fee", async () => {
    const row = assessment(3);
    expect(await recordFeeAssessment(conn.db, row, ledger(row), MONTH)).toBe("recorded");
    const zero = assessment(3, {
      id: `fee_assessed:${ACC}3:2243-10`,
      pdFrom: NEXT.from,
      pdTo: NEXT.to,
      fee: 0n,
    });
    expect(await recordFeeAssessment(conn.db, zero, ledger(zero), NEXT)).toBe("recorded");
    const open = (await openFeeInvoices(conn.db)).filter((r) => r.accountId.startsWith(ACC));
    expect(open).toEqual([
      { assessmentId: row.id, accountId: row.accountId, optHashInLedger: true, fee: row.fee, pdTo: row.pdTo },
    ]);
    const txId = `${row.accountId}-${(MONTH.to + 3) * DAY}-000000000`;
    const msg = { msgId: `fee_collected:${txId}`, payload: "{}" };
    const pay = { assessmentId: row.id, txId, amount: row.fee };
    expect(await recordFeeInvoicePayment(conn.db, { ...pay, amount: row.fee + 1n }, msg)).toBe(
      "over-assessed",
    );
    expect(await recordFeeInvoicePayment(conn.db, pay, msg)).toBe("recorded");
    expect(await recordFeeInvoicePayment(conn.db, pay, msg)).toBe("already-collected");
    expect(await getFeeCollection(conn.db, row.id)).toMatchObject({ method: "invoice", result: "SUCCESS" });
    expect((await openFeeInvoices(conn.db)).filter((r) => r.accountId.startsWith(ACC))).toEqual([]);
    // An invoice is not an allowance pull: it does not count against the spend window.
    expect(await lastFeePullAt(conn.db, row.accountId)).toBeUndefined();
  });
});
