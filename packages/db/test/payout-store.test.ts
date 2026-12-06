import { eq, like } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { migrateDatabase } from "../src/migrate.ts";
import {
  dropPayoutTrigger,
  markPayoutTriggerConfirmed,
  markPayoutTriggerFailed,
  payoutKeeperClients,
  payoutTriggeredAccounts,
  payoutTriggerPeriod,
  recordPayoutTrigger,
  unconfirmedPayoutTriggers,
} from "../src/payout-store.ts";
import { clients, costs, ledgerOutbox, payoutTriggers } from "../src/schema.ts";
import { createDb } from "../src/store.ts";

const ownerUrl = process.env["TEST_MIGRATION_DATABASE_URL"];
const appUrl = process.env["TEST_DATABASE_URL"];

/** Test-only IDs: accounts 0.0.7770000x, agent 0.0.777000999, a far-future period. */
const ACC = "0.0.7770000";
const AGENT = "0.0.777000999";
const PD = 99_990;
const at = (secondsIntoDay: number, nanos = 0) =>
  `${AGENT}-${PD * 86_400 + secondsIntoDay}-${String(nanos).padStart(9, "0")}`;

describe("payoutTriggerPeriod", () => {
  it("is the staking period of the transaction ID's valid start", () => {
    expect(payoutTriggerPeriod("0.0.9203808-1796468523-418955964")).toBe(20792);
    expect(() => payoutTriggerPeriod("0.0.1@1796468523.418955964")).toThrow(/mirror transaction ID/);
  });
});

describe.skipIf(!ownerUrl || !appUrl)("payout store (live database)", () => {
  let conn: ReturnType<typeof createDb>;
  const clean = async () => {
    await conn.db.delete(payoutTriggers).where(like(payoutTriggers.accountId, `${ACC}%`));
    await conn.db.delete(costs).where(like(costs.id, `hedera_fee:${AGENT}-%`));
    await conn.db.delete(ledgerOutbox).where(like(ledgerOutbox.msgId, `payout_trigger:${AGENT}-%`));
    await conn.db.delete(clients).where(like(clients.accountId, `${ACC}%`));
  };
  const cost = async (txId: string) =>
    conn.db
      .select({ kind: costs.kind, amount: costs.amount, currency: costs.currency, pd: costs.pd })
      .from(costs)
      .where(eq(costs.txId, txId));
  const queued = async (txId: string) =>
    conn.db
      .select({ payload: ledgerOutbox.payload, state: ledgerOutbox.state })
      .from(ledgerOutbox)
      .where(eq(ledgerOutbox.msgId, `payout_trigger:${txId}`));
  /** The outbox treats payloads as opaque; core builds the real one (see the keeper's tests). */
  const ledger = (txId: string, variant = "") => ({
    msgId: `payout_trigger:${txId}`,
    payload: JSON.stringify({ t: "payout_trigger", tx: txId, variant }),
  });
  const mine = async () =>
    (await unconfirmedPayoutTriggers(conn.db, 10_000)).filter((r) => r.accountId.startsWith(ACC));

  beforeAll(async () => {
    await migrateDatabase(ownerUrl ?? "");
    conn = createDb(appUrl ?? "");
    await clean();
  });
  afterAll(async () => {
    await clean();
    await conn.close();
  });

  it("records one trigger per account per day, idempotent on the transaction ID", async () => {
    const a = `${ACC}1`;
    const row = { accountId: a, txId: at(43_200), reason: "stale_365" as const };
    expect(await recordPayoutTrigger(conn.db, row)).toBe("recorded");
    expect(await recordPayoutTrigger(conn.db, row)).toBe("duplicate");
    expect(await recordPayoutTrigger(conn.db, { ...row, txId: at(50_000) })).toBe("already-triggered");
    // Another account under the same transaction ID is refused, never overwritten.
    expect(await recordPayoutTrigger(conn.db, { ...row, accountId: `${ACC}2` })).toBe("already-triggered");
    // The next day is a new day.
    expect(await recordPayoutTrigger(conn.db, { ...row, txId: at(86_400 + 10) })).toBe("recorded");
    expect(await payoutTriggeredAccounts(conn.db, PD)).toEqual(new Set([a]));
    expect(await payoutTriggeredAccounts(conn.db, PD + 1)).toEqual(new Set([a]));
    expect(await payoutTriggeredAccounts(conn.db, PD + 2)).toEqual(new Set());
  });

  it("serialises concurrent records for the same account and day", async () => {
    const a = `${ACC}3`;
    const results = await Promise.all(
      [1, 2, 3, 4].map((i) =>
        recordPayoutTrigger(conn.db, { accountId: a, txId: at(43_200, i), reason: "pre_assessment" }),
      ),
    );
    expect(results.filter((r) => r === "recorded")).toHaveLength(1);
    expect(results.filter((r) => r === "already-triggered")).toHaveLength(3);
  });

  it("confirms once: sets reward_paid, records the fee and queues payout_trigger in one transaction", async () => {
    const a = `${ACC}4`;
    const txId = at(43_300);
    await recordPayoutTrigger(conn.db, { accountId: a, txId, reason: "stale_365" });
    expect((await mine()).some((r) => r.txId === txId)).toBe(true);
    const big = 9_007_199_254_740_993n; // 2^53 + 1: must survive the NUMERIC round trip
    const msg = ledger(txId);
    expect(await markPayoutTriggerConfirmed(conn.db, txId, big, { amount: 224_131n, pd: PD }, msg)).toBe(
      "confirmed",
    );
    // A re-confirm writes nothing new, whatever it carries.
    expect(
      await markPayoutTriggerConfirmed(conn.db, txId, 1n, { amount: 1n, pd: PD }, ledger(txId, "changed")),
    ).toBe("unchanged");
    expect((await mine()).some((r) => r.txId === txId)).toBe(false);
    const [row] = await conn.db.select().from(payoutTriggers).where(eq(payoutTriggers.txId, txId));
    expect(row?.rewardPaid).toBe(big);
    expect(await cost(txId)).toEqual([{ kind: "hedera_fee", amount: 224_131n, currency: "tinybar", pd: PD }]);
    expect(await queued(txId)).toEqual([{ payload: msg.payload, state: "pending" }]);
    expect(await dropPayoutTrigger(conn.db, txId)).toBe(false); // confirmed rows stay
  });

  it("an outbox conflict rolls the confirmation back; the same payload already queued is accepted", async () => {
    const a = `${ACC}11`;
    const [t1, t2] = [at(44_000), at(44_100)];
    await recordPayoutTrigger(conn.db, { accountId: a, txId: t1, reason: "stale_365" });
    await conn.db.insert(ledgerOutbox).values({ msgId: `payout_trigger:${t1}`, payload: "other" });
    expect(await markPayoutTriggerConfirmed(conn.db, t1, 5n, { amount: 9n, pd: PD }, ledger(t1))).toBe(
      "ledger-conflict",
    );
    const [row] = await conn.db.select().from(payoutTriggers).where(eq(payoutTriggers.txId, t1));
    expect(row?.rewardPaid).toBeNull();
    expect(await cost(t1)).toEqual([]);
    expect(await queued(t1)).toEqual([{ payload: "other", state: "pending" }]);

    await conn.db.delete(payoutTriggers).where(eq(payoutTriggers.txId, t1)); // free the day for t2
    expect(await recordPayoutTrigger(conn.db, { accountId: a, txId: t2, reason: "stale_365" })).toBe(
      "recorded",
    );
    await conn.db.insert(ledgerOutbox).values({ msgId: `payout_trigger:${t2}`, payload: ledger(t2).payload });
    expect(await markPayoutTriggerConfirmed(conn.db, t2, 5n, { amount: 9n, pd: PD }, ledger(t2))).toBe(
      "confirmed",
    );
    expect(await cost(t2)).toEqual([{ kind: "hedera_fee", amount: 9n, currency: "tinybar", pd: PD }]);
  });

  it("refuses a ledger message that is not the trigger's own", async () => {
    await expect(
      markPayoutTriggerConfirmed(conn.db, at(44_200), 1n, { amount: 1n, pd: PD }, ledger(at(44_300))),
    ).rejects.toThrow(/not the payout_trigger/);
  });

  it("lists unconfirmed triggers with the holder's opt_hash_in_ledger (true without a client row)", async () => {
    await conn.db.insert(clients).values([
      { accountId: `${ACC}12`, walletKind: "hashpack", status: "onboarding", optHashInLedger: false },
      { accountId: `${ACC}13`, walletKind: "hashpack", status: "onboarding", optHashInLedger: true },
    ]);
    const rows = [`${ACC}12`, `${ACC}13`, `${ACC}14`].map((accountId, i) => ({
      accountId,
      txId: at(45_000 + i),
      reason: "pre_assessment" as const,
    }));
    for (const r of rows) expect(await recordPayoutTrigger(conn.db, r)).toBe("recorded");
    const listed = (await mine()).filter((r) => rows.some((x) => x.txId === r.txId));
    expect(listed).toEqual([
      { ...rows[0], optHashInLedger: false },
      { ...rows[1], optHashInLedger: true },
      { ...rows[2], optHashInLedger: true },
    ]);
  });

  it("a failed trigger frees the day and still records its fee", async () => {
    const a = `${ACC}5`;
    const txId = at(43_400);
    await recordPayoutTrigger(conn.db, { accountId: a, txId, reason: "stale_365" });
    expect(await markPayoutTriggerFailed(conn.db, txId, { amount: 200_000n, pd: PD })).toBe(true);
    expect(await markPayoutTriggerFailed(conn.db, txId, { amount: 200_000n, pd: PD })).toBe(false);
    expect(await cost(txId)).toEqual([{ kind: "hedera_fee", amount: 200_000n, currency: "tinybar", pd: PD }]);
    expect(await payoutTriggeredAccounts(conn.db, PD)).not.toContain(a);
    expect(await recordPayoutTrigger(conn.db, { accountId: a, txId: at(43_500), reason: "stale_365" })).toBe(
      "recorded",
    );
  });

  it("drops an unseen trigger so the account can be triggered again", async () => {
    const a = `${ACC}6`;
    const txId = at(43_600);
    await recordPayoutTrigger(conn.db, { accountId: a, txId, reason: "stale_365" });
    expect(await dropPayoutTrigger(conn.db, txId)).toBe(true);
    expect(await dropPayoutTrigger(conn.db, txId)).toBe(false);
    expect(await cost(txId)).toEqual([]);
    expect(await recordPayoutTrigger(conn.db, { accountId: a, txId: at(43_700), reason: "stale_365" })).toBe(
      "recorded",
    );
  });

  it("lists active and paused clients with their tier", async () => {
    await conn.db.insert(clients).values([
      { accountId: `${ACC}7`, tier: "paid", walletKind: "hashpack", status: "active" },
      { accountId: `${ACC}8`, tier: "free", walletKind: "ledger", status: "paused" },
      { accountId: `${ACC}9`, tier: "paid", walletKind: "manual", status: "onboarding" },
      { accountId: `${ACC}10`, tier: "free", walletKind: "other", status: "offboarded" },
    ]);
    const rows = (await payoutKeeperClients(conn.db)).filter((r) => r.accountId.startsWith(ACC));
    expect(rows).toEqual([
      { accountId: `${ACC}7`, tier: "paid" },
      { accountId: `${ACC}8`, tier: "free" },
    ]);
  });
});
