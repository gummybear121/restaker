import { like } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { migrateDatabase } from "../src/migrate.ts";
import {
  enqueueLedgerMessage,
  markLedgerConfirmed,
  markLedgerSubmitted,
  pendingLedgerMessages,
  requeueLedgerMessage,
  submittedLedgerMessages,
} from "../src/outbox.ts";
import { ledgerOutbox } from "../src/schema.ts";
import { createDb } from "../src/store.ts";

const ownerUrl = process.env["TEST_MIGRATION_DATABASE_URL"];
const appUrl = process.env["TEST_DATABASE_URL"];
const PREFIX = "test-outbox:";

describe.skipIf(!ownerUrl || !appUrl)("ledger outbox (live database)", () => {
  let conn: ReturnType<typeof createDb>;
  const clean = () => conn.db.delete(ledgerOutbox).where(like(ledgerOutbox.msgId, `${PREFIX}%`));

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
});
