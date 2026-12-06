import { readFileSync } from "node:fs";
import { join } from "node:path";
import { PrivateKey } from "@hiero-ledger/sdk";
import {
  AccountSchema,
  decodeLedgerMessage,
  encodeLedgerMessage,
  parseMirrorJson,
  payoutTriggerLedgerMessage,
  periodOf,
  periodStartSeconds,
  type Account,
} from "@restaker/core";
import type { KeeperClientRow, PayoutTriggerRow, TriggerFee } from "@restaker/db";
import {
  clients as clientsTable,
  costs as costsTable,
  createDb,
  ledgerOutbox,
  markPayoutTriggerConfirmed,
  payoutTriggerPeriod,
  payoutTriggers,
  recordPayoutTrigger,
} from "@restaker/db";
import { inspectPayoutTrigger, type PayoutTriggerConfirmation } from "@restaker/hedera";
import { eq, like } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { migrateDatabase } from "../../../../packages/db/src/migrate.ts";
import {
  dbPayoutTriggerStore,
  EXPIRY_GRACE_S,
  isFirstOfMonth,
  previousMonthEnd,
  runPayoutKeeper,
  type PayoutKeeperDeps,
  type PayoutTriggerStore,
} from "./payout-keeper.ts";
import { saltedHolderRef } from "./reconcile.ts";

const FX = join(import.meta.dirname, "../../../../packages/core/test/fixtures/mainnet/pd-20792");
const account = (id: string): Account =>
  AccountSchema.parse(parseMirrorJson(readFileSync(join(FX, `account-${id}.json`), "utf8")));

/** Real mainnet accounts read in period 20792 (see packages/core payout-keeper.test.ts). */
const STALE = "0.0.10223690"; // node 27, stake_period_start period 20530
const DAILY = "0.0.10928850"; // node 20, stake_period_start period 20791 (paid daily)
const ACCOUNTS = new Map([STALE, DAILY].map((id) => [id, account(id)]));
const AGENT = "0.0.9000002";

/** 20530 + 301: the first period in which STALE is past STALE_DAYS (2027-01-13, not a month start). */
const STALE_PD = 20_831;
/** 2027-01-01, a month start: DAILY's start 20791 is before the December assessment's pdTo. */
const JAN_1 = 20_819;
const noon = (pd: number) => new Date((periodStartSeconds(pd) + 43_200) * 1000);

/**
 * The payout-store semantics of packages/db (which has live DB tests), in memory. `optHash` is every
 * holder's opt_hash_in_ledger.
 */
function memoryStore(clients: KeeperClientRow[], optHash = false) {
  const rows = new Map<string, PayoutTriggerRow & { rewardPaid?: bigint }>();
  const costs: { txId: string; fee: TriggerFee }[] = [];
  const outbox = new Map<string, string>();
  const store: PayoutTriggerStore = {
    clients: async () => clients,
    triggeredInPeriod: async (pd) =>
      new Set([...rows.values()].filter((r) => payoutTriggerPeriod(r.txId) === pd).map((r) => r.accountId)),
    unconfirmed: async () =>
      [...rows.values()]
        .filter((r) => r.rewardPaid === undefined)
        .map(({ accountId, txId, reason }) => ({ accountId, txId, reason, optHashInLedger: optHash })),
    record: async (row) => {
      const same = rows.get(row.txId);
      if (same) return same.accountId === row.accountId ? "duplicate" : "already-triggered";
      const pd = payoutTriggerPeriod(row.txId);
      if ([...rows.values()].some((r) => r.accountId === row.accountId && payoutTriggerPeriod(r.txId) === pd))
        return "already-triggered";
      rows.set(row.txId, { ...row });
      return "recorded";
    },
    markConfirmed: async (txId, rewardPaid, fee, ledger) => {
      const r = rows.get(txId);
      if (!r || r.rewardPaid !== undefined) return "unchanged";
      const queued = outbox.get(ledger.msgId);
      if (queued !== undefined && queued !== ledger.payload) return "ledger-conflict";
      r.rewardPaid = rewardPaid;
      outbox.set(ledger.msgId, ledger.payload);
      costs.push({ txId, fee });
      return "confirmed";
    },
    markFailed: async (txId, fee) => {
      const r = rows.get(txId);
      if (!r || r.rewardPaid !== undefined) return false;
      rows.delete(txId);
      costs.push({ txId, fee });
      return true;
    },
    drop: async (txId) => {
      const r = rows.get(txId);
      if (!r || r.rewardPaid !== undefined) return false;
      return rows.delete(txId);
    },
  };
  return { store, rows, costs, outbox };
}

const key = PrivateKey.generateED25519();

function setup(
  clients: KeeperClientRow[],
  over: {
    live?: number[];
    confirm?: (txId: string, account: string) => PayoutTriggerConfirmation;
    sendFails?: boolean;
    optHash?: boolean;
  } = {},
) {
  const mem = memoryStore(clients, over.optHash);
  const sent: Uint8Array[] = [];
  let signs = 0;
  const deps: PayoutKeeperDeps = {
    store: mem.store,
    account: async (id) => {
      const a = ACCOUNTS.get(id);
      if (!a) throw new Error(`404 ${id}`);
      return a;
    },
    liveNodeIds: async () => new Set(over.live ?? [20, 27]),
    payer: AGENT,
    submitNodeAccountId: "0.0.3",
    signer: {
      publicKey: key.publicKey.toStringDer(),
      sign: async (b) => {
        signs++;
        return key.sign(b);
      },
    },
    send: async (b) => {
      if (over.sendFails) throw new Error("UNAVAILABLE");
      sent.push(b);
    },
    confirm: async (txId, acc) => over.confirm?.(txId, acc) ?? { state: "not-found" },
    sleep: async () => undefined,
  };
  return { deps, mem, sent, signs: () => signs };
}

const confirmed = (rewardPaid: bigint): PayoutTriggerConfirmation => ({
  state: "confirmed",
  rewardPaid,
  chargedFee: 224_131n,
  consensusTimestamp: `${periodStartSeconds(STALE_PD) + 43_210}.000000001`,
});

describe("month helpers", () => {
  it("previousMonthEnd and isFirstOfMonth", () => {
    expect(previousMonthEnd(20_792)).toBe(periodOf(Date.UTC(2026, 10, 30) / 1000)); // 2026-11-30
    expect(previousMonthEnd(JAN_1)).toBe(JAN_1 - 1); // 2026-12-31
    expect(isFirstOfMonth(JAN_1)).toBe(true);
    expect(isFirstOfMonth(STALE_PD)).toBe(false);
  });
});

describe("runPayoutKeeper: stale_365 protection", () => {
  const clients: KeeperClientRow[] = [
    { accountId: STALE, tier: "free" },
    { accountId: DAILY, tier: "free" },
  ];

  it("sends one signed 1-tinybar trigger for the stale client and records it before the mirror sees it", async () => {
    const { deps, mem, sent } = setup(clients);
    const r = await runPayoutKeeper(deps, { now: noon(STALE_PD) });
    expect(r).toMatchObject({ period: STALE_PD, method: "one-tinybar", preAssessment: false, problems: [] });
    expect(r.planned.map((t) => [t.accountId, t.reasons])).toEqual([[STALE, ["stale_365"]]]);
    expect(r.planned[0]?.pays).toEqual({ first: 20_531, last: STALE_PD - 1 });
    expect(r.sent).toHaveLength(1);
    const txId = r.sent[0]?.txId ?? "";
    expect(txId).toBe(`${AGENT}-${periodStartSeconds(STALE_PD) + 43_200 - 5}-000000000`);
    expect([...mem.rows.values()]).toEqual([{ accountId: STALE, txId, reason: "stale_365" }]);
    expect(mem.costs).toEqual([]);

    expect(sent).toHaveLength(1);
    const v = inspectPayoutTrigger(sent[0] ?? new Uint8Array());
    expect(v).toMatchObject({ payer: AGENT, memo: "restaker:payout:v1", nodeAccountIds: ["0.0.3"] });
    expect(v.transfers).toEqual(
      expect.arrayContaining([
        { account: AGENT, amount: -1n },
        { account: STALE, amount: 1n },
      ]),
    );
    expect(v.signedBy(key.publicKey.toStringDer())).toBe(true);
  });

  it("a second run the same day confirms the first trigger, records its fee and sends nothing", async () => {
    const { deps, mem, sent } = setup(clients, { confirm: () => confirmed(1_234_567n) });
    await runPayoutKeeper(
      { ...deps, confirm: async () => ({ state: "not-found" }) },
      { now: noon(STALE_PD) },
    );
    const later = new Date(noon(STALE_PD).getTime() + 3_600_000);
    const r = await runPayoutKeeper(deps, { now: later });
    expect(r.confirmed).toEqual([
      {
        accountId: STALE,
        txId: expect.any(String),
        rewardPaid: 1_234_567n,
        chargedFee: 224_131n,
        ledgerMsgId: `payout_trigger:${r.confirmed[0]?.txId}`,
      },
    ]);
    expect(mem.costs).toEqual([{ txId: r.confirmed[0]?.txId, fee: { amount: 224_131n, pd: STALE_PD } }]);
    expect(r.sent).toEqual([]);
    expect(r.skipped).toEqual([{ accountId: STALE, reasons: ["stale_365"], skip: "already-triggered" }]);
    expect(sent).toHaveLength(1);
  });

  it("skips a stale client on a removed node: the reward is forfeited, a trigger would pay 0", async () => {
    const { deps, sent } = setup(clients, { live: [20] });
    const r = await runPayoutKeeper(deps, { now: noon(STALE_PD) });
    expect(r.skipped).toEqual([{ accountId: STALE, reasons: ["stale_365"], skip: "removed-node" }]);
    expect(r.sent).toEqual([]);
    expect(sent).toEqual([]);
  });

  it("dry run: plans the transfers, signs nothing, sends nothing, writes nothing", async () => {
    const { deps, mem, sent, signs } = setup(clients, { confirm: () => confirmed(1n) });
    await mem.store.record({ accountId: DAILY, txId: `${AGENT}-1796000000-000000000`, reason: "stale_365" });
    const r = await runPayoutKeeper(
      { ...deps, method: "zero-value-pair" },
      { now: noon(STALE_PD), dryRun: true },
    );
    expect(r.dryRun).toBe(true);
    expect(r.wouldSend).toEqual([
      {
        accountId: STALE,
        reason: "stale_365",
        transfers: [
          { account: STALE, amount: 0n },
          { account: AGENT, amount: 0n },
        ],
      },
    ]);
    expect(r.sent).toEqual([]);
    expect(r.confirmed).toEqual([]); // no confirmation writes either
    expect(signs()).toBe(0);
    expect(sent).toEqual([]);
    expect(mem.rows.size).toBe(1);
    expect(mem.costs).toEqual([]);
  });

  it("never triggers the agent's own account, and defers over maxTriggers", async () => {
    const { deps } = setup([{ accountId: AGENT, tier: "paid" }, ...clients]);
    const r = await runPayoutKeeper(deps, { now: noon(STALE_PD), maxTriggers: 0 });
    expect(r.deferred).toEqual([STALE]);
    expect(r.sent).toEqual([]);
    expect(r.problems).toEqual([]); // the agent's account was not even read
  });

  it("reports an unreadable account and carries on", async () => {
    const { deps } = setup([{ accountId: "0.0.404", tier: "free" }, ...clients]);
    const r = await runPayoutKeeper(deps, { now: noon(STALE_PD) });
    expect(r.problems).toEqual([{ accountId: "0.0.404", detail: "account read: Error: 404 0.0.404" }]);
    expect(r.sent.map((s) => s.accountId)).toEqual([STALE]);
  });
});

describe("runPayoutKeeper: pre_assessment for paid clients", () => {
  it("on the 1st of the month triggers a paid client whose reward is not yet realised", async () => {
    const { deps } = setup([
      { accountId: DAILY, tier: "paid" },
      { accountId: STALE, tier: "free" },
    ]);
    const r = await runPayoutKeeper(deps, { now: new Date((periodStartSeconds(JAN_1) + 3_000) * 1000) });
    expect(r.preAssessment).toBe(true);
    expect(r.sent).toEqual([{ accountId: DAILY, txId: expect.any(String), reason: "pre_assessment" }]);
    expect(r.planned[0]?.pays).toEqual({ first: 20_792, last: JAN_1 - 1 });
  });

  it("not on other days unless asked, and never for free clients", async () => {
    const day2 = noon(JAN_1 + 1);
    const paid = setup([{ accountId: DAILY, tier: "paid" }]);
    expect((await runPayoutKeeper(paid.deps, { now: day2 })).sent).toEqual([]);
    const forced = await runPayoutKeeper(paid.deps, { now: day2, preAssessment: true });
    expect(forced.sent.map((s) => s.reason)).toEqual(["pre_assessment"]);
    const free = setup([{ accountId: DAILY, tier: "free" }]);
    expect((await runPayoutKeeper(free.deps, { now: noon(JAN_1) })).sent).toEqual([]);
  });

  it("uses an injected assessment end", async () => {
    const { deps } = setup([{ accountId: DAILY, tier: "paid" }]);
    const r = await runPayoutKeeper(
      { ...deps, assessmentPdTo: () => 20_791 }, // already realised through 20791
      { now: noon(JAN_1) },
    );
    expect(r.planned).toEqual([]);
  });
});

describe("runPayoutKeeper: settling triggers", () => {
  const clients: KeeperClientRow[] = [{ accountId: STALE, tier: "free" }];

  it("waits for an unseen trigger inside its window, then drops it and triggers again", async () => {
    const { deps, mem } = setup(clients);
    const first = await runPayoutKeeper(deps, { now: noon(STALE_PD) });
    const tx1 = first.sent[0]?.txId ?? "";
    const soon = await runPayoutKeeper(deps, { now: new Date(noon(STALE_PD).getTime() + 60_000) });
    expect(soon.waiting).toEqual([tx1]);
    expect(soon.sent).toEqual([]);
    const late = new Date(noon(STALE_PD).getTime() + (120 + EXPIRY_GRACE_S + 10) * 1000);
    const again = await runPayoutKeeper(deps, { now: late });
    expect(again.dropped).toEqual([tx1]);
    expect(again.sent).toHaveLength(1);
    expect(again.sent[0]?.txId).not.toBe(tx1);
    expect([...mem.rows.keys()]).toEqual([again.sent[0]?.txId]);
  });

  it("a failed record frees the day, records its fee and is reported", async () => {
    const consensusTimestamp = `${periodStartSeconds(STALE_PD) + 43_210}.000000001`;
    const { deps, mem } = setup(clients, {
      confirm: () => ({
        state: "failed",
        result: "INSUFFICIENT_PAYER_BALANCE",
        chargedFee: 200_000n,
        consensusTimestamp,
      }),
    });
    const first = await runPayoutKeeper(deps, { now: noon(STALE_PD) });
    const tx1 = first.sent[0]?.txId ?? "";
    const next = await runPayoutKeeper(deps, { now: new Date(noon(STALE_PD).getTime() + 60_000) });
    expect(next.failed).toEqual([
      { accountId: STALE, txId: tx1, result: "INSUFFICIENT_PAYER_BALANCE", chargedFee: 200_000n },
    ]);
    expect(mem.costs).toEqual([{ txId: tx1, fee: { amount: 200_000n, pd: STALE_PD } }]);
    expect(next.sent).toHaveLength(1); // the day was freed
  });

  it("reports a mismatched record and leaves it for a person", async () => {
    const { deps, mem } = setup(clients, {
      confirm: () => ({ state: "mismatch", reason: "transaction is CRYPTOUPDATEACCOUNT" }),
    });
    await runPayoutKeeper(deps, { now: noon(STALE_PD) });
    const r = await runPayoutKeeper(deps, { now: new Date(noon(STALE_PD).getTime() + 60_000) });
    expect(r.problems).toEqual([
      { accountId: STALE, txId: expect.any(String), detail: "mismatch: transaction is CRYPTOUPDATEACCOUNT" },
    ]);
    expect(mem.rows.size).toBe(1);
    expect(mem.costs).toEqual([]);
  });

  it("a send that throws keeps the row (exactly once) and is reported", async () => {
    const { deps, mem } = setup(clients, { sendFails: true });
    const r = await runPayoutKeeper(deps, { now: noon(STALE_PD) });
    expect(r.problems).toEqual([
      {
        accountId: STALE,
        txId: r.sent[0]?.txId,
        detail: "send failed (dropped after expiry if unseen): Error: UNAVAILABLE",
      },
    ]);
    expect(mem.rows.size).toBe(1);
  });

  it("confirmAfterMs confirms this run's trigger in the same run", async () => {
    const { deps, mem } = setup(clients, { confirm: () => confirmed(42n) });
    let slept = 0;
    const r = await runPayoutKeeper(
      { ...deps, sleep: async (ms) => void (slept = ms) },
      { now: noon(STALE_PD), confirmAfterMs: 15_000 },
    );
    expect(slept).toBe(15_000);
    expect(r.confirmed).toEqual([
      {
        accountId: STALE,
        txId: r.sent[0]?.txId,
        rewardPaid: 42n,
        chargedFee: 224_131n,
        ledgerMsgId: `payout_trigger:${r.sent[0]?.txId}`,
      },
    ]);
    expect(mem.costs).toHaveLength(1);
    expect(mem.outbox.size).toBe(1);
  });
});

/** Consensus time of `confirmed()`, as the message's `ts`. */
const CONSENSUS_AT = new Date((periodStartSeconds(STALE_PD) + 43_210) * 1000);
const SALT = "payout-keeper-test-salt";

describe("runPayoutKeeper: the payout_trigger ledger message", () => {
  const clients: KeeperClientRow[] = [{ accountId: STALE, tier: "free" }];

  /** Sends today's trigger (unseen), then confirms it in a second run with `deps2`. */
  async function sendThenConfirm(over: Parameters<typeof setup>[1], deps2: Partial<PayoutKeeperDeps> = {}) {
    const s = setup(clients, over);
    const first = await runPayoutKeeper(
      { ...s.deps, confirm: async () => ({ state: "not-found" }) },
      { now: noon(STALE_PD) },
    );
    const txId = first.sent[0]?.txId ?? "";
    const r = await runPayoutKeeper(
      { ...s.deps, ...deps2 },
      { now: new Date(noon(STALE_PD).getTime() + 60_000) },
    );
    return { ...s, txId, r };
  }

  it("queues it with the confirmation: account ID holder, the trigger tx, consensus period and time", async () => {
    const { mem, txId, r } = await sendThenConfirm({ confirm: () => confirmed(1_234_567n) });
    expect(txId.startsWith(`${AGENT}-`)).toBe(true); // paid by the agent, not the holder
    expect(r.unpublished).toEqual([]);
    const expected = payoutTriggerLedgerMessage(STALE, txId, "stale_365", STALE_PD, CONSENSUS_AT);
    expect([...mem.outbox]).toEqual([[`payout_trigger:${txId}`, encodeLedgerMessage(expected)]]);
    expect(decodeLedgerMessage(mem.outbox.get(`payout_trigger:${txId}`) ?? "")).toMatchObject({
      t: "payout_trigger",
      c: STALE,
      tx: txId,
      reason: "stale_365",
      pd: STALE_PD,
      ts: CONSENSUS_AT.toISOString(),
    });
    // A re-confirm writes nothing new.
    const again = await mem.store.markConfirmed(
      txId,
      1n,
      { amount: 1n, pd: STALE_PD },
      {
        msgId: `payout_trigger:${txId}`,
        payload: encodeLedgerMessage(expected),
      },
    );
    expect(again).toBe("unchanged");
    expect(mem.costs).toHaveLength(1);
  });

  it("maps pre_assessment onto the message's reason", async () => {
    const s = setup([{ accountId: DAILY, tier: "paid" }], { confirm: () => confirmed(7n) });
    const r = await runPayoutKeeper(s.deps, { now: noon(JAN_1), confirmAfterMs: 1 });
    const txId = r.sent[0]?.txId ?? "";
    expect(r.confirmed.map((c) => c.ledgerMsgId)).toEqual([`payout_trigger:${txId}`]);
    expect(decodeLedgerMessage(s.mem.outbox.get(`payout_trigger:${txId}`) ?? "")).toMatchObject({
      c: DAILY,
      reason: "pre_assessment",
    });
  });

  it("an opted-in holder with a salt: a salted hash, and the tx is still published", async () => {
    const holderRef = saltedHolderRef(SALT);
    const { mem, txId, r } = await sendThenConfirm(
      { confirm: () => confirmed(5n), optHash: true },
      { holderRef },
    );
    const hashed = await holderRef(STALE, true);
    expect(hashed).toMatch(/^h:[0-9a-f]{32}$/);
    expect(r.confirmed).toHaveLength(1);
    const msg = decodeLedgerMessage(mem.outbox.get(`payout_trigger:${txId}`) ?? "");
    expect(msg).toMatchObject({ c: hashed, tx: txId });
    expect(mem.outbox.get(`payout_trigger:${txId}`)).not.toContain(STALE);
  });

  it("an opted-in holder without a salt stays unconfirmed and unpublished until a run can publish", async () => {
    const { deps, mem, txId, r } = await sendThenConfirm({ confirm: () => confirmed(5n), optHash: true });
    expect(r.confirmed).toEqual([]);
    expect(r.unpublished).toEqual([{ accountId: STALE, txId, detail: expect.stringMatching(/^ledger: /) }]);
    expect(r.problems).toEqual([]);
    expect(mem.rows.get(txId)?.rewardPaid).toBeUndefined();
    expect(mem.costs).toEqual([]);
    expect(mem.outbox.size).toBe(0);
    // Once the salt is configured, the next run confirms and publishes from the mirror record.
    const later = await runPayoutKeeper(
      { ...deps, holderRef: saltedHolderRef(SALT) },
      { now: new Date(noon(STALE_PD).getTime() + 120_000) },
    );
    expect(later.unpublished).toEqual([]);
    expect(later.confirmed.map((c) => c.txId)).toEqual([txId]);
    expect(mem.rows.get(txId)?.rewardPaid).toBe(5n);
    expect(mem.costs).toEqual([{ txId, fee: { amount: 224_131n, pd: STALE_PD } }]);
    expect(mem.outbox.has(`payout_trigger:${txId}`)).toBe(true);
  });

  it("a different payload already under the id: nothing is confirmed and it is reported", async () => {
    const s = setup(clients, { confirm: () => confirmed(5n) });
    const first = await runPayoutKeeper(
      { ...s.deps, confirm: async () => ({ state: "not-found" }) },
      { now: noon(STALE_PD) },
    );
    const txId = first.sent[0]?.txId ?? "";
    s.mem.outbox.set(`payout_trigger:${txId}`, "other");
    const r = await runPayoutKeeper(s.deps, { now: new Date(noon(STALE_PD).getTime() + 60_000) });
    expect(r.confirmed).toEqual([]);
    expect(r.problems).toEqual([
      {
        accountId: STALE,
        txId,
        detail: `ledger conflict: the outbox holds another payout_trigger:${txId}; nothing was confirmed`,
      },
    ]);
    expect(s.mem.rows.get(txId)?.rewardPaid).toBeUndefined();
    expect(s.mem.costs).toEqual([]);
  });

  it("never publishes a trigger whose payer is not the agent", async () => {
    const s = setup(clients, { confirm: () => confirmed(5n) });
    const txId = `${STALE}-${periodStartSeconds(STALE_PD) + 100}-000000000`;
    await s.mem.store.record({ accountId: STALE, txId, reason: "stale_365" });
    const r = await runPayoutKeeper(s.deps, { now: noon(STALE_PD), maxTriggers: 0 });
    expect(r.confirmed).toEqual([]);
    expect(r.problems).toEqual([
      { accountId: STALE, txId, detail: `not published: the trigger's payer is not the agent ${AGENT}` },
    ]);
    expect(s.mem.outbox.size).toBe(0);
    expect(s.mem.costs).toEqual([]);
  });
});

const ownerUrl = process.env["TEST_MIGRATION_DATABASE_URL"];
const appUrl = process.env["TEST_DATABASE_URL"];

describe.skipIf(!ownerUrl || !appUrl)("runPayoutKeeper on the payout store (live database)", () => {
  /** Test-only IDs: the agent 0.0.777020999 pays every trigger here; holders 0.0.7770200x. */
  const LIVE_AGENT = "0.0.777020999";
  const ACC = "0.0.7770200";
  let conn: ReturnType<typeof createDb>;
  const clean = async () => {
    await conn.db.delete(payoutTriggers).where(like(payoutTriggers.txId, `${LIVE_AGENT}-%`));
    await conn.db.delete(costsTable).where(like(costsTable.id, `hedera_fee:${LIVE_AGENT}-%`));
    await conn.db.delete(ledgerOutbox).where(like(ledgerOutbox.msgId, `payout_trigger:${LIVE_AGENT}-%`));
    await conn.db.delete(clientsTable).where(like(clientsTable.accountId, `${ACC}%`));
  };
  const outbox = async (txId: string) =>
    (
      await conn.db
        .select({ payload: ledgerOutbox.payload })
        .from(ledgerOutbox)
        .where(eq(ledgerOutbox.msgId, `payout_trigger:${txId}`))
    ).map((r) => r.payload);
  const trigger = async (txId: string) =>
    (await conn.db.select().from(payoutTriggers).where(eq(payoutTriggers.txId, txId)))[0];
  const fees = async (txId: string) =>
    conn.db
      .select({ amount: costsTable.amount, pd: costsTable.pd })
      .from(costsTable)
      .where(eq(costsTable.txId, txId));

  beforeAll(async () => {
    await migrateDatabase(ownerUrl ?? "");
    conn = createDb(appUrl ?? "");
    await clean();
  });
  afterAll(async () => {
    await clean();
    await conn.close();
  });

  /** The keeper against the live store; only this test's triggers are confirmed, others are left alone. */
  function liveDeps(holders: KeeperClientRow[], mine: (txId: string) => boolean): PayoutKeeperDeps {
    const { deps } = setup(holders, { confirm: (txId) => (mine(txId) ? confirmed(31_415n) : notMine) });
    return {
      ...deps,
      payer: LIVE_AGENT,
      store: { ...dbPayoutTriggerStore(conn.db), clients: async () => holders },
    };
  }
  const notMine: PayoutTriggerConfirmation = { state: "mismatch", reason: "not this test's" };
  const mineOnly = (r: { problems: { txId?: string }[] }) =>
    r.problems.filter((p) => p.txId?.startsWith(`${LIVE_AGENT}-`));

  it("real stale fixture: sends, confirms and queues payout_trigger in one transaction; idempotent", async () => {
    // STALE has no clients row: opt_hash_in_ledger defaults to true, so it needs the salt.
    const holders: KeeperClientRow[] = [{ accountId: STALE, tier: "free" }];
    const mine = (tx: string) => tx.startsWith(`${LIVE_AGENT}-`);
    const first = await runPayoutKeeper(liveDeps(holders, mine), { now: noon(STALE_PD), confirmAfterMs: 1 });
    const txId = first.sent[0]?.txId ?? "";
    expect(first.sent).toEqual([{ accountId: STALE, txId, reason: "stale_365" }]);
    expect(first.unpublished).toEqual([{ accountId: STALE, txId, detail: expect.stringMatching(/salt/i) }]);
    expect((await trigger(txId))?.rewardPaid).toBeNull();
    expect(await fees(txId)).toEqual([]);
    expect(await outbox(txId)).toEqual([]);

    const holderRef = saltedHolderRef(SALT);
    const later = new Date(noon(STALE_PD).getTime() + 60_000);
    const second = await runPayoutKeeper({ ...liveDeps(holders, mine), holderRef }, { now: later });
    expect(second.confirmed.filter((c) => c.txId === txId)).toEqual([
      {
        accountId: STALE,
        txId,
        rewardPaid: 31_415n,
        chargedFee: 224_131n,
        ledgerMsgId: `payout_trigger:${txId}`,
      },
    ]);
    expect(second.sent).toEqual([]); // already triggered today
    const expected = encodeLedgerMessage(
      payoutTriggerLedgerMessage(await holderRef(STALE, true), txId, "stale_365", STALE_PD, CONSENSUS_AT),
    );
    expect(await outbox(txId)).toEqual([expected]);
    expect((await trigger(txId))?.rewardPaid).toBe(31_415n);
    expect(await fees(txId)).toEqual([{ amount: 224_131n, pd: STALE_PD }]);

    // A re-confirm writes nothing new.
    const ledger = { msgId: `payout_trigger:${txId}`, payload: expected };
    expect(await markPayoutTriggerConfirmed(conn.db, txId, 1n, { amount: 1n, pd: STALE_PD }, ledger)).toBe(
      "unchanged",
    );
    const third = await runPayoutKeeper({ ...liveDeps(holders, mine), holderRef }, { now: later });
    expect(third.confirmed.filter((c) => c.txId === txId)).toEqual([]);
    expect(await outbox(txId)).toEqual([expected]);
    expect(await fees(txId)).toEqual([{ amount: 224_131n, pd: STALE_PD }]);
  });

  it("reads opt_hash_in_ledger from clients, and rolls a payload conflict back", async () => {
    const pd = 99_970;
    const tx = (s: number) => `${LIVE_AGENT}-${pd * 86_400 + s}-000000000`;
    const [open, conflicted] = [`${ACC}1`, `${ACC}2`];
    await conn.db.insert(clientsTable).values([
      { accountId: open, walletKind: "hashpack", status: "active", optHashInLedger: false },
      { accountId: conflicted, walletKind: "hashpack", status: "active", optHashInLedger: false },
    ]);
    await recordPayoutTrigger(conn.db, { accountId: open, txId: tx(100), reason: "pre_assessment" });
    await recordPayoutTrigger(conn.db, { accountId: conflicted, txId: tx(200), reason: "stale_365" });
    await conn.db.insert(ledgerOutbox).values({ msgId: `payout_trigger:${tx(200)}`, payload: "other" });

    const ours = new Set([tx(100), tx(200)]);
    const r = await runPayoutKeeper(
      liveDeps([], (t) => ours.has(t)),
      { now: noon(pd) },
    );
    // Default holder ref (no salt) is enough: both holders publish by account ID.
    expect(r.unpublished.filter((u) => ours.has(u.txId))).toEqual([]);
    expect(r.confirmed.filter((c) => ours.has(c.txId)).map((c) => c.accountId)).toEqual([open]);
    expect(decodeLedgerMessage((await outbox(tx(100)))[0] ?? "")).toMatchObject({
      c: open,
      tx: tx(100),
      reason: "pre_assessment",
    });
    expect(mineOnly(r)).toEqual([
      {
        accountId: conflicted,
        txId: tx(200),
        detail: `ledger conflict: the outbox holds another payout_trigger:${tx(200)}; nothing was confirmed`,
      },
    ]);
    expect((await trigger(tx(200)))?.rewardPaid).toBeNull();
    expect(await fees(tx(200))).toEqual([]);
    expect(await outbox(tx(200))).toEqual(["other"]);
  });
});
