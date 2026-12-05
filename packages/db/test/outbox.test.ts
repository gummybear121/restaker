import { like } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { migrateDatabase } from "../src/migrate.ts";
import {
  enqueueLedgerMessage,
  hcsCostForPeriod,
  markLedgerConfirmed,
  markLedgerSubmitted,
  pendingLedgerMessages,
  requeueLedgerMessage,
  submittedLedgerMessages,
} from "../src/outbox.ts";
import { costs, ledgerOutbox } from "../src/schema.ts";
import { createDb } from "../src/store.ts";

const ownerUrl = process.env["TEST_MIGRATION_DATABASE_URL"];
const appUrl = process.env["TEST_DATABASE_URL"];
const PREFIX = "test-outbox:";

describe.skipIf(!ownerUrl || !appUrl)("ledger outbox (live database)", () => {
  let conn: ReturnType<typeof createDb>;
  const clean = async () => {
    await conn.db.delete(ledgerOutbox).where(like(ledgerOutbox.msgId, `${PREFIX}%`));
    await conn.db.delete(costs).where(like(costs.id, "hcs:test-outbox-%"));
  };

  beforeAll(async () => {
    await migrateDatabase(ownerUrl ?? "");
    conn = createDb(appUrl ?? "");
    await clean();
  });
  afterAll(async () => {
    await clean();
    await conn.close();
  });

  it("is idempotent on the message id and refuses a different payload under the same id", async () => {
    const id = `${PREFIX}snapshot:20792`;
    expect(await enqueueLedgerMessage(conn.db, id, '{"a":1}')).toBe("queued");
    expect(await enqueueLedgerMessage(conn.db, id, '{"a":1}')).toBe("duplicate");
    expect(await enqueueLedgerMessage(conn.db, id, '{"a":2}')).toBe("conflict");
    const pending = (await pendingLedgerMessages(conn.db, 500)).filter((r) => r.msgId.startsWith(PREFIX));
    expect(pending).toEqual([{ msgId: id, payload: '{"a":1}' }]);
  });

  it("moves pending → submitted → confirmed once, never backwards", async () => {
    const id = `${PREFIX}cost:1`;
    await enqueueLedgerMessage(conn.db, id, "{}");
    expect(await markLedgerConfirmed(conn.db, id, 1n, "ab")).toBe(false); // not submitted yet
    expect(await markLedgerSubmitted(conn.db, id, "0.0.1-1796428800-000000000")).toBe(true);
    expect(await markLedgerSubmitted(conn.db, id, "0.0.1-1796428800-000000001")).toBe(false);
    expect(await markLedgerConfirmed(conn.db, id, 7n, "ab".repeat(24))).toBe(true);
    expect((await pendingLedgerMessages(conn.db, 500)).some((r) => r.msgId === id)).toBe(false);
  });

  it("requeues an expired submission only under its exact transaction ID", async () => {
    const id = `${PREFIX}cost:2`;
    const tx = "0.0.1-1796428800-000000002";
    await enqueueLedgerMessage(conn.db, id, "{}");
    await markLedgerSubmitted(conn.db, id, tx);
    const mine = (await submittedLedgerMessages(conn.db, 500)).filter((r) => r.msgId === id);
    expect(mine).toEqual([{ msgId: id, payload: "{}", submittedTx: tx }]);
    expect(await requeueLedgerMessage(conn.db, id, "0.0.1-1796428800-000000003")).toBe(false);
    expect(await requeueLedgerMessage(conn.db, id, tx)).toBe(true);
    expect((await pendingLedgerMessages(conn.db, 500)).some((r) => r.msgId === id)).toBe(true);
    expect(await requeueLedgerMessage(conn.db, id, tx)).toBe(false); // already pending
  });

  it("records the charged fee with the confirmation, once, and sums a period exactly", async () => {
    const pd = 99990;
    const big = 9_007_199_254_740_993n; // 2^53 + 1: must survive the NUMERIC round trip
    for (const [i, amount] of [
      [1, 620_999n],
      [2, big],
    ] as const) {
      const id = `${PREFIX}cost:fee-${i}`;
      const tx = `test-outbox-0.0.1-1796428800-00000001${i}`;
      await enqueueLedgerMessage(conn.db, id, "{}");
      await markLedgerSubmitted(conn.db, id, tx);
      const fee = { txId: tx, amount, pd };
      expect(await markLedgerConfirmed(conn.db, id, BigInt(i), "ab", fee)).toBe(true);
      expect(await markLedgerConfirmed(conn.db, id, BigInt(i), "ab", fee)).toBe(false); // not submitted any more
    }
    expect(await hcsCostForPeriod(conn.db, pd)).toEqual({ amount: 620_999n + big, messages: 2 });
    expect(await hcsCostForPeriod(conn.db, pd + 1)).toEqual({ amount: 0n, messages: 0 });
  });
});
