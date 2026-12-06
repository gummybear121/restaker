import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { decodeLedgerMessage } from "@restaker/core";
import type {
  AllowanceChange,
  AllowanceSeen,
  AllowanceWatchRow,
  NextFee,
  RecordAllowanceResult,
  RecordAllowanceSeenResult,
} from "@restaker/db";
import { auditLog, clients, createDb, ledgerOutbox } from "@restaker/db";
import { allowancePath, Mirror } from "@restaker/hedera";
import { eq, like } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { migrateDatabase } from "../../../../packages/db/src/migrate.ts";
import type { AllowanceReport, AllowanceStore } from "./allowances.ts";
import {
  allowanceAlerts,
  allowanceChange,
  allowanceHealthCheck,
  allowanceLedgerRow,
  allowanceTxPath,
  dbAllowanceStore,
  readAllowanceTx,
  runAllowanceWatch,
} from "./allowances.ts";
import { accountIdHolderRef, saltedHolderRef } from "./reconcile.ts";

/**
 * Real mainnet mirror responses, read 2026-12-06 (apps/agent/test/fixtures/allowance-watch):
 * - 0.0.9632391 → 0.0.1063982: 4 HBAR granted, 3 HBAR left, timestamp.from 1794689405.764975106. The
 *   transaction there is the inner CRYPTOAPPROVEALLOWANCE of an atomic batch (0.0.9632391-1794689381-979694509).
 * - 0.0.4325850 → 0.0.4368166: 60 HBAR granted, 24 left, timestamp.from 1762658109.159382000 (approved
 *   2025-11-09, spent since): pulls lower `amount` and keep the approving transaction's timestamp.
 * - 0.0.9632391 → 0.0.10479156: no allowance (`allowances: []`).
 */
const FX = join(import.meta.dirname, "..", "..", "test", "fixtures", "allowance-watch");
const read = (f: string) => readFileSync(join(FX, f), "utf8");

const HOLDER = "0.0.9632391";
const AGENT = "0.0.1063982";
const REAL_ALLOWANCE = read("allowance-0.0.9632391-to-0.0.1063982.json");
const REAL_TX = read("tx-at-1794689405.764975106.json");
const SINCE = "1794689405.764975106";
const TX = "0.0.9632391-1794689381-979694509";

const SPENT_HOLDER = "0.0.4325850";
const SPENT_AGENT = "0.0.4368166";
const SPENT_ALLOWANCE = read("allowance-0.0.4325850-to-0.0.4368166.json");
const SPENT_SINCE = "1762658109.159382000";
const SPENT_TX_PAGE = read("tx-at-1762658109.159382000.json");

const NONE_AGENT = "0.0.10479156";
const NO_ALLOWANCE = read("allowance-0.0.9632391-to-0.0.10479156-none.json");

/** Handmade from the real body: the holder approved 0 (the mirror would show it at the same time). */
const ZERO_ALLOWANCE = REAL_ALLOWANCE.replace('"amount":300000000', '"amount":0').replace(
  '"amount_granted":400000000',
  '"amount_granted":0',
);
/** Handmade from the real page: what is at the timestamp is not an approval. */
const NOT_APPROVAL_TX = REAL_TX.replace('"name":"CRYPTOAPPROVEALLOWANCE"', '"name":"CRYPTOTRANSFER"');

const HBAR = 100_000_000n;
const SALT = "test-salt-0123456789";
const hashOf = (account: string) =>
  `h:${createHmac("sha256", SALT).update(account).digest("hex").slice(0, 32)}`;

/** A Mirror replaying bodies by exact path and query; anything else is a 404. */
function replayMirror(routes: Record<string, string>): { mirror: Mirror; log: string[] } {
  const log: string[] = [];
  const fetchFn = (input: string | URL | Request) => {
    const u = new URL(String(input));
    const key = `${u.pathname}${u.search}`;
    log.push(key);
    const body = routes[key];
    return Promise.resolve(
      body === undefined
        ? new Response('{"_status":{"messages":[{"message":"Not found"}]}}', { status: 404 })
        : new Response(body),
    );
  };
  const mirror = new Mirror([{ name: "replay", baseUrl: "http://mirror.test" }], {
    fetch: fetchFn as typeof fetch,
    retry: { maxAttempts: 1 },
  });
  return { mirror, log };
}

const client = (accountId: string, over: Partial<AllowanceWatchRow> = {}): AllowanceWatchRow => ({
  accountId,
  tier: "paid",
  walletKind: "hashpack",
  status: "active",
  allowanceCap: null,
  optHashInLedger: false,
  ...over,
});

/** In-memory store with recordAllowanceChange's semantics. */
function memoryStore(rows: AllowanceWatchRow[], fees: Record<string, NextFee> = {}) {
  const caps = new Map(rows.map((r) => [r.accountId, r.allowanceCap]));
  const outbox = new Map<string, string>();
  const recorded: AllowanceChange[] = [];
  const seen: AllowanceSeen[] = [];
  const store: AllowanceStore = {
    recordSeen: (s): Promise<RecordAllowanceSeenResult> => {
      if (!caps.has(s.accountId)) return Promise.resolve("not-found");
      seen.push(s);
      return Promise.resolve("recorded");
    },
    watchedClients: () =>
      Promise.resolve(rows.map((r) => ({ ...r, allowanceCap: caps.get(r.accountId) ?? null }))),
    nextFees: (ids) =>
      Promise.resolve(new Map(ids.flatMap((id) => (fees[id] ? [[id, fees[id]] as const] : [])))),
    recordChange: (c): Promise<RecordAllowanceResult> => {
      if (!caps.has(c.accountId)) return Promise.resolve("not-found");
      const queued = outbox.get(c.ledger.msgId);
      if (queued !== undefined)
        return Promise.resolve(queued === c.ledger.payload ? "duplicate" : "ledger-conflict");
      if (caps.get(c.accountId) !== c.before) return Promise.resolve("stale");
      caps.set(c.accountId, c.cap);
      outbox.set(c.ledger.msgId, c.ledger.payload);
      recorded.push(c);
      return Promise.resolve("recorded");
    },
  };
  return { store, caps, outbox, recorded, seen };
}

const NOW = new Date("2026-12-06T09:10:00Z");

describe("allowanceChange", () => {
  const listed = (granted: bigint) => ({
    owner: HOLDER,
    spender: AGENT,
    remaining: 0n,
    granted,
    since: SINCE,
  });
  it("classifies the mirror's approved amount against the recorded cap", () => {
    expect(allowanceChange(null, undefined)).toBeUndefined();
    expect(allowanceChange(0n, undefined)).toBeUndefined();
    expect(allowanceChange(null, listed(0n))).toBeUndefined();
    expect(allowanceChange(null, listed(5n))).toEqual({ state: "granted", cap: 5n });
    expect(allowanceChange(0n, listed(5n))).toEqual({ state: "granted", cap: 5n });
    expect(allowanceChange(5n, listed(5n))).toBeUndefined();
    expect(allowanceChange(5n, listed(9n))).toEqual({ state: "changed", cap: 9n });
    expect(allowanceChange(9n, listed(5n))).toEqual({ state: "changed", cap: 5n });
    expect(allowanceChange(5n, listed(0n))).toEqual({ state: "revoked", cap: 0n });
    expect(allowanceChange(5n, undefined)).toEqual({ state: "revoked", cap: 0n });
  });
});

describe("readAllowanceTx", () => {
  it("finds the approving transaction at the allowance's timestamp (real batch inner transaction)", () => {
    expect(allowanceTxPath(SINCE)).toBe(`/api/v1/transactions?timestamp=${SINCE}&limit=2`);
    expect(readAllowanceTx(REAL_TX, SINCE)).toEqual({ found: true, tx: TX });
    expect(readAllowanceTx(SPENT_TX_PAGE, SPENT_SINCE)).toEqual({
      found: true,
      tx: "0.0.4325850-1762658097-528279138",
    });
    expect(() => allowanceTxPath("1794689405")).toThrow(/mirror timestamp/);
  });

  it("refuses anything else", () => {
    expect(readAllowanceTx(NOT_APPROVAL_TX, SINCE)).toEqual({
      found: false,
      reason: `the transaction at ${SINCE} is CRYPTOTRANSFER`,
    });
    expect(
      readAllowanceTx(REAL_TX.replace('"result":"SUCCESS"', '"result":"INVALID_SIGNATURE"'), SINCE),
    ).toMatchObject({
      found: false,
    });
    expect(readAllowanceTx(REAL_TX, SPENT_SINCE)).toEqual({
      found: false,
      reason: `0 transactions at ${SPENT_SINCE}`,
    });
  });
});

describe("allowanceLedgerRow", () => {
  it("keys an account-ID holder's message by the transaction, at its consensus time", () => {
    const row = allowanceLedgerRow(HOLDER, 4n * HBAR, "granted", TX, SINCE);
    expect(row.msgId).toBe(`allowance:${TX}`);
    expect(decodeLedgerMessage(row.payload)).toEqual({
      p: "restaker",
      v: 1,
      t: "allowance",
      id: `allowance:${TX}`,
      pd: 20771,
      ts: "2026-11-14T20:50:05.764Z",
      c: HOLDER,
      cap: "400000000",
      state: "granted",
    });
  });

  it("leaves the transaction ID (and so the holder's account) out of a hashed holder's message", () => {
    const h = hashOf(HOLDER);
    const row = allowanceLedgerRow(h, 0n, "revoked", TX, SINCE);
    expect(row.msgId).toBe(`allowance:${h}:1794689405`);
    expect(row.payload).not.toContain("9632391");
    expect(decodeLedgerMessage(row.payload)).toMatchObject({ c: h, cap: "0", state: "revoked", pd: 20771 });
    expect(() => allowanceLedgerRow(h, 5n, "revoked", TX, SINCE)).toThrow(RangeError);
  });
});

describe("runAllowanceWatch", () => {
  const routes = {
    [allowancePath(HOLDER, AGENT)]: REAL_ALLOWANCE,
    [allowanceTxPath(SINCE)]: REAL_TX,
  };

  it("publishes a new allowance with its transaction and alerts when it is below the next fee", async () => {
    const fee: NextFee = { assessmentId: `fee_assessed:${HOLDER}:2026-11`, fee: 5n * HBAR, pdTo: 20787 };
    const m = memoryStore([client(HOLDER)], { [HOLDER]: fee });
    const { mirror, log } = replayMirror(routes);
    const deps = { mirror, store: m.store, holderRef: accountIdHolderRef, agentAccountId: AGENT };
    const report = await runAllowanceWatch(deps, { now: NOW });

    expect(log).toEqual([allowancePath(HOLDER, AGENT), allowanceTxPath(SINCE)]);
    expect(report.changes).toEqual([
      {
        accountId: HOLDER,
        state: "granted",
        before: null,
        cap: 4n * HBAR,
        tx: TX,
        ledgerMsgId: `allowance:${TX}`,
        result: "recorded",
      },
    ]);
    expect(m.recorded[0]).toMatchObject({
      consensusTimestamp: SINCE,
      remaining: 3n * HBAR,
      actor: "agent:allowances",
    });
    expect(report.observed).toEqual([
      {
        accountId: HOLDER,
        walletKind: "hashpack",
        tier: "paid",
        recorded: null,
        granted: 4n * HBAR,
        remaining: 3n * HBAR,
        since: SINCE,
        nextFee: fee,
      },
    ]);
    expect(report.alerts).toEqual([
      {
        kind: "below-next-fee",
        accountId: HOLDER,
        detail: `remaining allowance 3 HBAR is below the next fee 5 HBAR (${fee.assessmentId})`,
      },
    ]);
    expect(report.unconfirmed).toEqual([]);
    expect(report.errors).toEqual([]);

    // The next hour: nothing changed, nothing written, only the allowance read; the alert stands.
    const again = await runAllowanceWatch({ ...deps, mirror: replayMirror(routes).mirror }, { now: NOW });
    expect(again.changes).toEqual([]);
    expect(m.recorded).toHaveLength(1);
    expect(again.alerts.map((a) => a.kind)).toEqual(["below-next-fee"]);
  });

  it("publishes a changed amount; a spent allowance keeps its approving transaction (real)", async () => {
    const m = memoryStore([client(SPENT_HOLDER, { allowanceCap: 50n * HBAR })]);
    const { mirror } = replayMirror({
      [allowancePath(SPENT_HOLDER, SPENT_AGENT)]: SPENT_ALLOWANCE,
      [allowanceTxPath(SPENT_SINCE)]: SPENT_TX_PAGE,
    });
    const report = await runAllowanceWatch(
      { mirror, store: m.store, holderRef: accountIdHolderRef, agentAccountId: SPENT_AGENT },
      { now: NOW },
    );
    expect(report.changes).toMatchObject([{ state: "changed", before: 50n * HBAR, cap: 60n * HBAR }]);
    expect(m.caps.get(SPENT_HOLDER)).toBe(60n * HBAR);
    expect(report.alerts).toEqual([]);
  });

  it("publishes a revocation listed at 0 and alerts once", async () => {
    const m = memoryStore([client(HOLDER, { allowanceCap: 4n * HBAR })]);
    const { mirror } = replayMirror({ ...routes, [allowancePath(HOLDER, AGENT)]: ZERO_ALLOWANCE });
    const deps = { mirror, store: m.store, holderRef: accountIdHolderRef, agentAccountId: AGENT };
    const report = await runAllowanceWatch(deps, { now: NOW });
    expect(report.changes).toMatchObject([{ state: "revoked", cap: 0n, result: "recorded" }]);
    expect(decodeLedgerMessage(m.outbox.get(`allowance:${TX}`) ?? "")).toMatchObject({
      state: "revoked",
      cap: "0",
    });
    expect(report.alerts).toEqual([
      { kind: "revoked", accountId: HOLDER, detail: `allowance of 4 HBAR to ${AGENT} approved at 0` },
    ]);
    const again = await runAllowanceWatch(deps, { now: NOW });
    expect(again.alerts).toEqual([]);
  });

  it("does not publish a revocation it cannot tie to a transaction, and keeps alerting", async () => {
    const fee: NextFee = { assessmentId: "fee_assessed:x", fee: HBAR, pdTo: 20787 };
    const m = memoryStore([client(HOLDER, { allowanceCap: 4n * HBAR })], { [HOLDER]: fee });
    const { mirror, log } = replayMirror({ [allowancePath(HOLDER, NONE_AGENT)]: NO_ALLOWANCE });
    const deps = { mirror, store: m.store, holderRef: accountIdHolderRef, agentAccountId: NONE_AGENT };
    const report = await runAllowanceWatch(deps, { now: NOW });
    expect(log).toEqual([allowancePath(HOLDER, NONE_AGENT)]);
    expect(report.changes).toEqual([]);
    expect(report.unconfirmed).toEqual([
      {
        accountId: HOLDER,
        state: "revoked",
        before: 4n * HBAR,
        cap: 0n,
        reason: "the mirror lists no allowance, so the revoking transaction cannot be identified",
      },
    ]);
    // One alert per holder: revoked, not also below-next-fee.
    expect(report.alerts).toEqual([
      {
        kind: "revoked",
        accountId: HOLDER,
        detail: `allowance of 4 HBAR to ${NONE_AGENT} no longer listed on the mirror`,
      },
    ]);
    expect(m.recorded).toEqual([]);
    expect((await runAllowanceWatch(deps, { now: NOW })).alerts.map((a) => a.kind)).toEqual(["revoked"]);
  });

  it("stores the remaining allowance on every read, changed or not; nothing for an unread holder", async () => {
    const m = memoryStore([client(HOLDER), client("0.0.12")]);
    const deps = { store: m.store, holderRef: accountIdHolderRef, agentAccountId: AGENT };
    const later = new Date(NOW.getTime() + 3_600_000);
    await runAllowanceWatch({ ...deps, mirror: replayMirror(routes).mirror }, { now: NOW });
    // The next hour the cap is unchanged (nothing recorded) but the reading is stored again.
    const again = await runAllowanceWatch({ ...deps, mirror: replayMirror(routes).mirror }, { now: later });
    expect(again.changes.filter((c) => c.accountId === HOLDER)).toEqual([]);
    expect(m.recorded).toHaveLength(1);
    expect(m.seen).toEqual([
      { accountId: HOLDER, remaining: 3n * HBAR, seenAt: NOW },
      { accountId: HOLDER, remaining: 3n * HBAR, seenAt: later },
    ]);
    // No allowance listed: remaining 0.
    const none = memoryStore([client(HOLDER, { allowanceCap: 4n * HBAR })]);
    const { mirror } = replayMirror({ [allowancePath(HOLDER, NONE_AGENT)]: NO_ALLOWANCE });
    await runAllowanceWatch(
      { mirror, store: none.store, holderRef: accountIdHolderRef, agentAccountId: NONE_AGENT },
      { now: NOW },
    );
    expect(none.seen).toEqual([{ accountId: HOLDER, remaining: 0n, seenAt: NOW }]);
  });

  it("reports a reading it could not store, and still records the change", async () => {
    const m = memoryStore([client(HOLDER)]);
    const store: AllowanceStore = {
      ...m.store,
      recordSeen: () => Promise.reject(new Error("connection reset")),
    };
    const report = await runAllowanceWatch(
      { mirror: replayMirror(routes).mirror, store, holderRef: accountIdHolderRef, agentAccountId: AGENT },
      { now: NOW },
    );
    expect(report.errors).toEqual([
      { accountId: HOLDER, error: "remaining allowance not stored: connection reset" },
    ]);
    expect(report.changes).toMatchObject([{ state: "granted", result: "recorded" }]);
  });

  it("does not publish when the transaction at the timestamp is not a successful approval", async () => {
    const m = memoryStore([client(HOLDER)]);
    const { mirror } = replayMirror({ ...routes, [allowanceTxPath(SINCE)]: NOT_APPROVAL_TX });
    const report = await runAllowanceWatch(
      { mirror, store: m.store, holderRef: accountIdHolderRef, agentAccountId: AGENT },
      { now: NOW },
    );
    expect(report.unconfirmed).toMatchObject([
      { state: "granted", reason: `the transaction at ${SINCE} is CRYPTOTRANSFER` },
    ]);
    expect(m.recorded).toEqual([]);
  });

  it("reports mirror failures and holders it may not name, and records nothing for them", async () => {
    const m = memoryStore([client(HOLDER, { optHashInLedger: true }), client("0.0.12")]);
    const { mirror } = replayMirror(routes);
    const report = await runAllowanceWatch(
      { mirror, store: m.store, holderRef: accountIdHolderRef, agentAccountId: AGENT },
      { now: NOW },
    );
    expect(report.errors.map((e) => e.accountId)).toEqual([HOLDER, "0.0.12"]);
    expect(report.errors[0]?.error).toMatch(/salted hash/);
    expect(report.errors[1]?.error).toMatch(/404/);
    expect(report.alerts.map((a) => a.kind)).toEqual(["unreadable", "unreadable"]);
    expect(m.recorded).toEqual([]);
  });

  it("publishes a hashed holder without their account in the message", async () => {
    const m = memoryStore([client(HOLDER, { optHashInLedger: true })]);
    const { mirror } = replayMirror(routes);
    const report = await runAllowanceWatch(
      { mirror, store: m.store, holderRef: saltedHolderRef(SALT), agentAccountId: AGENT },
      { now: NOW },
    );
    const id = `allowance:${hashOf(HOLDER)}:1794689405`;
    expect(report.changes).toMatchObject([{ ledgerMsgId: id, result: "recorded" }]);
    expect(m.outbox.get(id)).not.toContain("9632391");
  });
});

describe("allowanceAlerts and allowanceHealthCheck", () => {
  const base: Omit<AllowanceReport, "alerts"> = {
    at: NOW.toISOString(),
    spender: AGENT,
    clients: 2,
    observed: [],
    changes: [],
    unconfirmed: [],
    errors: [],
  };
  it("skips Ledger holders for the next-fee alert and holders without a recorded cap for revoked", () => {
    const fee: NextFee = { assessmentId: "a", fee: 10n, pdTo: 1 };
    const obs = (accountId: string, over: Partial<AllowanceReport["observed"][number]>) => ({
      accountId,
      walletKind: "hashpack" as const,
      tier: "paid" as const,
      recorded: null,
      granted: null,
      remaining: 0n,
      ...over,
    });
    const alerts = allowanceAlerts({
      ...base,
      observed: [
        obs("0.0.1", { walletKind: "ledger", nextFee: fee }),
        obs("0.0.2", { nextFee: fee }), // never approved, a fee is due
        obs("0.0.3", { recorded: 0n }), // revoked earlier, already recorded
        obs("0.0.4", { recorded: 20n, granted: 20n, remaining: 10n, nextFee: fee }), // exactly enough
      ],
    });
    expect(alerts).toEqual([
      {
        kind: "below-next-fee",
        accountId: "0.0.2",
        detail: "remaining allowance 0 HBAR is below the next fee 0.0000001 HBAR (a)",
      },
    ]);
  });

  it("is skipped before a run, ok without alerts, alert otherwise", () => {
    expect(allowanceHealthCheck(undefined).status).toBe("skipped");
    expect(allowanceHealthCheck({ ...base, alerts: [] })).toEqual({
      name: "allowances",
      status: "ok",
      detail: `2 allowances checked at ${NOW.toISOString()}`,
    });
    expect(
      allowanceHealthCheck({ ...base, alerts: [{ kind: "revoked", accountId: "0.0.5", detail: "gone" }] }),
    ).toEqual({ name: "allowances", status: "alert", detail: "revoked 0.0.5: gone" });
  });
});

const ownerUrl = process.env["TEST_MIGRATION_DATABASE_URL"];
const appUrl = process.env["TEST_DATABASE_URL"];

describe.skipIf(!ownerUrl || !appUrl)("runAllowanceWatch on the database", () => {
  /** Test-only holder 0.0.77910001, given the real 0.0.9632391 allowance body. */
  const ACC = "0.0.7791000";
  const holder = `${ACC}1`;
  let conn: ReturnType<typeof createDb>;
  let owner: ReturnType<typeof createDb>;
  const clean = async () => {
    await owner.db.delete(auditLog).where(like(auditLog.entityId, `${ACC}%`));
    await conn.db
      .delete(ledgerOutbox)
      .where(eq(ledgerOutbox.msgId, `allowance:${hashOf(holder)}:1794689405`));
    await conn.db.delete(clients).where(like(clients.accountId, `${ACC}%`));
  };

  beforeAll(async () => {
    await migrateDatabase(ownerUrl ?? "");
    conn = createDb(appUrl ?? "");
    owner = createDb(ownerUrl ?? "");
    await clean();
    await conn.db
      .insert(clients)
      .values({ accountId: holder, tier: "paid", walletKind: "hashpack", status: "active" });
  });
  afterAll(async () => {
    await clean();
    await conn.close();
    await owner.close();
  });

  it("records the cap, queues the message and audits it, once", async () => {
    const { mirror } = replayMirror({
      [allowancePath(holder, AGENT)]: REAL_ALLOWANCE.replaceAll(HOLDER, holder),
      [allowanceTxPath(SINCE)]: REAL_TX,
    });
    const deps = {
      mirror,
      store: dbAllowanceStore(conn.db),
      holderRef: saltedHolderRef(SALT),
      agentAccountId: AGENT,
    };
    const report = await runAllowanceWatch(deps, { now: NOW });
    const mine = report.changes.filter((c) => c.accountId === holder);
    const id = `allowance:${hashOf(holder)}:1794689405`;
    expect(mine).toEqual([
      {
        accountId: holder,
        state: "granted",
        before: null,
        cap: 4n * HBAR,
        tx: TX,
        ledgerMsgId: id,
        result: "recorded",
      },
    ]);
    const [queued] = await conn.db.select().from(ledgerOutbox).where(eq(ledgerOutbox.msgId, id));
    expect(decodeLedgerMessage(queued?.payload ?? "")).toMatchObject({ c: hashOf(holder), cap: "400000000" });
    const [row] = await conn.db.select().from(clients).where(eq(clients.accountId, holder));
    expect(row?.allowanceCap).toBe(4n * HBAR);
    expect(row).toMatchObject({ allowanceRemaining: 3n * HBAR, allowanceSeenAt: NOW });
    const audit = await owner.db.select().from(auditLog).where(eq(auditLog.entityId, holder));
    expect(audit).toMatchObject([
      { action: "allowance:granted", actor: "agent:allowances", after: { tx: TX } },
    ]);

    const later = new Date(NOW.getTime() + 3_600_000);
    const again = await runAllowanceWatch(deps, { now: later });
    expect(again.changes.filter((c) => c.accountId === holder)).toEqual([]);
    // No change, but the reading is stored again.
    const [after] = await conn.db.select().from(clients).where(eq(clients.accountId, holder));
    expect(after).toMatchObject({
      allowanceCap: 4n * HBAR,
      allowanceRemaining: 3n * HBAR,
      allowanceSeenAt: later,
    });
  });
});
