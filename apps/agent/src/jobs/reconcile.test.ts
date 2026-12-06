import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { decodeLedgerMessage, periodStartSeconds } from "@restaker/core";
import type { CloseResult, OpenProposalRow, ProposalClose } from "@restaker/db";
import {
  auditLog,
  clients,
  createDb,
  executions,
  getExecution,
  ledgerOutbox,
  listOpenProposals,
  proposals,
} from "@restaker/db";
import { Mirror } from "@restaker/hedera";
import { eq, inArray, like } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { migrateDatabase } from "../../../../packages/db/src/migrate.ts";
import type { ReconcileStore } from "./reconcile.ts";
import {
  accountIdHolderRef,
  accountUpdatesPath,
  dbReconcileStore,
  runReconcile,
  saltedHolderRef,
} from "./reconcile.ts";

const FIXTURES = join(
  import.meta.dirname,
  "..",
  "..",
  "..",
  "..",
  "packages",
  "core",
  "test",
  "fixtures",
  "mainnet",
);
const read = (...p: string[]) => readFileSync(join(FIXTURES, ...p), "utf8");

/** Real mainnet responses: 0.0.10928850 on node 20 and its one CRYPTOUPDATEACCOUNT (2026-11-11, no memo). */
const REAL_ACCOUNT = read("pd-20792", "account-0.0.10928850.json");
const REAL_UPDATES = read("account-updates", "cryptoupdateaccount-0.0.10928850.json");
/** 0.0.10223690 on removed node 27. */
const REMOVED_NODE_ACCOUNT = read("pd-20792", "account-0.0.10223690.json");

/** A handmade account: the real 0.0.10928850 body (exact big balance kept) with ID and node replaced. */
const handAccount = (id: string, node: number | null, deleted = false) =>
  REAL_ACCOUNT.replace('"account":"0.0.10928850"', `"account":"${id}"`)
    .replace('"staked_node_id":20', `"staked_node_id":${node === null ? "null" : node}`)
    .replace('"deleted":false', `"deleted":${deleted}`);

interface HandTx {
  at: number;
  account: string;
  result?: string;
  memo?: string;
  scheduled?: boolean;
}
const txPage = (txs: HandTx[]) =>
  JSON.stringify({
    transactions: txs.map((t, i) => ({
      consensus_timestamp: `${t.at}.000000${String(i).padStart(3, "0")}`,
      transaction_id: `${t.account}-${t.at - 10}-000000000`,
      name: "CRYPTOUPDATEACCOUNT",
      result: t.result ?? "SUCCESS",
      memo_base64: Buffer.from(t.memo ?? "").toString("base64"),
      scheduled: t.scheduled ?? false,
      entity_id: t.account,
    })),
    links: { next: null },
  });
const EMPTY_PAGE = txPage([]);

interface Route {
  account: string;
  updates?: string;
}

/** A Mirror whose fetch replays bodies by account ID; anything else is a 404. */
function replayMirror(routes: Route[]): { mirror: Mirror; log: string[] } {
  const byId = new Map(routes.map((r) => [JSON.parse(r.account).account as string, r]));
  const log: string[] = [];
  const fetchFn = (input: string | URL | Request) => {
    const u = new URL(String(input));
    log.push(`${u.pathname}${u.search}`);
    const notFound = () =>
      Promise.resolve(new Response('{"_status":{"messages":[{"message":"Not found"}]}}', { status: 404 }));
    if (u.pathname.startsWith("/api/v1/accounts/")) {
      const r = byId.get(u.pathname.slice("/api/v1/accounts/".length));
      return r ? Promise.resolve(new Response(r.account)) : notFound();
    }
    if (u.pathname === "/api/v1/transactions") {
      // The real recording carries a next link (timestamp=lt:); its next page is empty.
      if (u.searchParams.get("timestamp")?.startsWith("lt:"))
        return Promise.resolve(new Response(EMPTY_PAGE));
      const r = byId.get(u.searchParams.get("account.id") ?? "");
      return r ? Promise.resolve(new Response(r.updates ?? EMPTY_PAGE)) : notFound();
    }
    return notFound();
  };
  const mirror = new Mirror([{ name: "replay", baseUrl: "http://mirror.test" }], {
    fetch: fetchFn as typeof fetch,
    retry: { maxAttempts: 1 },
  });
  return { mirror, log };
}

/** In-memory store with the same close semantics as packages/db closeProposal. */
function memoryStore(rows: OpenProposalRow[]) {
  const states = new Map<string, string>(rows.map((r) => [r.id, r.state]));
  const execs = new Map<string, ProposalClose["execution"]>();
  const outbox = new Map<string, string>();
  const audit: ProposalClose[] = [];
  const store: ReconcileStore = {
    listOpenProposals: () =>
      Promise.resolve(
        rows
          .filter((r) => states.get(r.id) === "open" || states.get(r.id) === "signed")
          .sort((a, b) => a.pd - b.pd || a.id.localeCompare(b.id)),
      ),
    closeProposal: (c): Promise<CloseResult> => {
      const s = states.get(c.proposalId);
      if (s === undefined) return Promise.resolve("not-found");
      if (s !== "open" && s !== "signed") return Promise.resolve("already-closed");
      if (c.ledger && outbox.has(c.ledger.msgId) && outbox.get(c.ledger.msgId) !== c.ledger.payload)
        return Promise.resolve("ledger-conflict");
      if (c.execution && !execs.has(c.proposalId)) execs.set(c.proposalId, c.execution);
      if (c.ledger) outbox.set(c.ledger.msgId, c.ledger.payload);
      states.set(c.proposalId, c.state);
      audit.push(c);
      return Promise.resolve("closed");
    },
  };
  return { store, states, execs, outbox, audit };
}

const closeOf = (pd: number) => periodStartSeconds(pd) + 23 * 3600 + 45 * 60;
const at = (pd: number, hour: number) => periodStartSeconds(pd) + hour * 3600;
const date = (s: number) => new Date(s * 1000);
/** When the pd-20792 account fixtures were fetched. */
const FETCHED = new Date("2026-12-05T14:08:41Z");

const row = (
  over: Partial<OpenProposalRow> & Pick<OpenProposalRow, "id" | "pd" | "accountId">,
): OpenProposalRow => ({
  fromNode: 20,
  toNode: 5,
  state: "open",
  expiresAt: date(closeOf(over.pd)),
  optHashInLedger: false,
  ...over,
});

describe("runReconcile on real mainnet responses", () => {
  it("records 0.0.10928850's move onto the target as path manual and queues move_executed once", async () => {
    const { mirror, log } = replayMirror([{ account: REAL_ACCOUNT, updates: REAL_UPDATES }]);
    const m = memoryStore([
      row({ id: "p-20", pd: 20768, accountId: "0.0.10928850", fromNode: 3, toNode: 20 }),
    ]);
    const report = await runReconcile(
      { mirror, store: m.store, holderRef: accountIdHolderRef },
      { now: FETCHED },
    );

    expect(log[0]).toBe("/api/v1/accounts/0.0.10928850?transactions=false");
    expect(log[1]).toBe(accountUpdatesPath("0.0.10928850", periodStartSeconds(20768)));
    expect(report).toMatchObject({
      proposals: 1,
      closed: [
        {
          proposalId: "p-20",
          state: "executed",
          path: "manual",
          tx: "0.0.10928850-1794416860-000000000",
          ledgerMsgId: "move_executed:p-20",
          result: "closed",
        },
      ],
      errors: [],
    });
    expect(m.execs.get("p-20")).toEqual({
      txId: "0.0.10928850-1794416860-000000000",
      result: "SUCCESS",
      confirmedPd: 20768,
      path: "manual",
    });
    expect(decodeLedgerMessage(m.outbox.get("move_executed:p-20") ?? "")).toEqual({
      p: "restaker",
      v: 1,
      t: "move_executed",
      id: "move_executed:p-20",
      pd: 20768,
      ts: "2026-11-11T17:08:02.000Z",
      c: "0.0.10928850",
      from: 3,
      to: 20,
      tx: "0.0.10928850-1794416860-000000000",
      dec: "p-20",
    });
    expect(m.audit[0]?.audit.detail).toMatchObject({
      memo: "none",
      firstRewardedPeriod: 20769,
      firstPayablePeriod: 20770,
    });

    // The next hour finds nothing open: no second message, no second execution.
    const again = await runReconcile(
      { mirror, store: m.store, holderRef: accountIdHolderRef },
      { now: FETCHED },
    );
    expect(again).toMatchObject({ proposals: 0, closed: [] });
    expect(m.outbox.size).toBe(1);
  });

  it("publishes a salted hash as c for a holder who opted in", async () => {
    const { mirror } = replayMirror([{ account: REAL_ACCOUNT, updates: REAL_UPDATES }]);
    const m = memoryStore([
      row({
        id: "p-20",
        pd: 20768,
        accountId: "0.0.10928850",
        fromNode: 3,
        toNode: 20,
        optHashInLedger: true,
      }),
    ]);
    const holderRef = saltedHolderRef("test-salt-0123456789");
    await runReconcile({ mirror, store: m.store, holderRef }, { now: FETCHED });
    const msg = decodeLedgerMessage(m.outbox.get("move_executed:p-20") ?? "");
    expect(msg).toMatchObject({ c: await holderRef("0.0.10928850", true) });
    if (msg.t !== "move_executed") throw new Error("wrong type");
    expect(msg.c).toMatch(/^h:[0-9a-f]{32}$/);
    // `tx` (the holder's transaction ID, whose payer part is the account) is left out for a hashed
    // holder, so nothing in the published line names the account.
    expect(msg.tx).toBeUndefined();
    expect(m.outbox.get("move_executed:p-20")).not.toContain("0.0.10928850");
    // The execution keeps the transaction ID off the ledger, in the database.
    expect(m.execs.get("p-20")?.txId.startsWith("0.0.10928850-")).toBe(true);
  });

  it("hashes exactly as the former local HMAC did: h: + 32 hex of HMAC-SHA256(salt, account)", async () => {
    const salt = "test-salt-0123456789";
    const holderRef = saltedHolderRef(salt);
    for (const id of ["0.0.10928850", "0.0.99990201"]) {
      expect(await holderRef(id, true)).toBe(
        `h:${createHmac("sha256", salt).update(id).digest("hex").slice(0, 32)}`,
      );
      expect(await holderRef(id, false)).toBe(id);
    }
  });

  it("leaves an opted-in holder open when no salt is configured", async () => {
    const { mirror } = replayMirror([{ account: REAL_ACCOUNT, updates: REAL_UPDATES }]);
    const m = memoryStore([
      row({
        id: "p-20",
        pd: 20768,
        accountId: "0.0.10928850",
        fromNode: 3,
        toNode: 20,
        optHashInLedger: true,
      }),
    ]);
    const report = await runReconcile(
      { mirror, store: m.store, holderRef: accountIdHolderRef },
      { now: FETCHED },
    );
    expect(report.errors).toEqual([
      { accountId: "0.0.10928850", proposalId: "p-20", error: expect.stringContaining("no ledger salt") },
    ]);
    expect(m.states.get("p-20")).toBe("open");
    expect(m.outbox.size).toBe(0);
  });

  it("keeps 0.0.10223690 (still on removed node 27) open during the day and expires it after 23:45", async () => {
    const { mirror } = replayMirror([{ account: REMOVED_NODE_ACCOUNT }]);
    const m = memoryStore([row({ id: "p-27", pd: 20792, accountId: "0.0.10223690", fromNode: 27 })]);
    const deps = { mirror, store: m.store, holderRef: accountIdHolderRef };

    expect(await runReconcile(deps, { now: FETCHED })).toMatchObject({ open: ["p-27"], closed: [] });
    expect(await runReconcile(deps, { now: date(closeOf(20792)) })).toMatchObject({ open: ["p-27"] });
    const late = await runReconcile(deps, { now: date(closeOf(20792) + 1) });
    expect(late.closed).toEqual([{ proposalId: "p-27", state: "expired", result: "closed" }]);
    expect(m.execs.size).toBe(0);
    expect(m.outbox.size).toBe(0);
  });
});

describe("runReconcile on handmade mirror responses", () => {
  const PD = 20792;

  it("decides every case in one pass and keeps going past a mirror failure", async () => {
    const { mirror } = replayMirror([
      // Our move, executed by a schedule, after a failed first attempt.
      {
        account: handAccount("0.0.99990201", 5),
        updates: txPage([
          { at: at(PD, 10), account: "0.0.99990201", result: "INVALID_SIGNATURE", memo: "restaker:move:v1" },
          { at: at(PD, 11), account: "0.0.99990201", memo: "restaker:move:p-sched", scheduled: true },
        ]),
      },
      // Our move failed and the account stayed: failed at expiry.
      {
        account: handAccount("0.0.99990202", 20),
        updates: txPage([
          {
            at: at(PD, 10),
            account: "0.0.99990202",
            result: "INSUFFICIENT_PAYER_BALANCE",
            memo: "restaker:move:v1",
          },
        ]),
      },
      // The holder moved to node 9 themselves.
      {
        account: handAccount("0.0.99990203", 9),
        updates: txPage([{ at: at(PD, 10), account: "0.0.99990203" }]),
      },
      // On node 9 with no update in the window.
      { account: handAccount("0.0.99990204", 9) },
      // 0.0.99990205 is missing: 404.
      // Moved onto the target the day after the window closed.
      {
        account: handAccount("0.0.99990206", 5),
        updates: txPage([{ at: at(PD + 1, 1), account: "0.0.99990206" }]),
      },
      // Deleted.
      { account: handAccount("0.0.99990207", null, true) },
    ]);
    const m = memoryStore([
      row({ id: "p-sched", pd: PD, accountId: "0.0.99990201" }),
      row({ id: "p-failed", pd: PD, accountId: "0.0.99990202" }),
      row({ id: "p-else", pd: PD, accountId: "0.0.99990203" }),
      row({ id: "p-unexp", pd: PD, accountId: "0.0.99990204" }),
      row({ id: "p-404", pd: PD, accountId: "0.0.99990205" }),
      row({ id: "p-late", pd: PD, accountId: "0.0.99990206" }),
      row({ id: "p-del", pd: PD, accountId: "0.0.99990207" }),
    ]);
    const report = await runReconcile(
      { mirror, store: m.store, holderRef: accountIdHolderRef, actor: "test" },
      { now: date(at(PD + 1, 2)) },
    );

    expect(report.closed).toEqual([
      {
        proposalId: "p-del",
        state: "rejected",
        result: "closed",
      },
      {
        proposalId: "p-else",
        state: "rejected",
        result: "closed",
      },
      {
        proposalId: "p-failed",
        state: "failed",
        path: "direct",
        tx: `0.0.99990202-${at(PD, 10) - 10}-000000000`,
        result: "closed",
      },
      {
        proposalId: "p-late",
        state: "expired",
        result: "closed",
      },
      {
        proposalId: "p-sched",
        state: "executed",
        path: "schedule",
        tx: `0.0.99990201-${at(PD, 11) - 10}-000000000`,
        ledgerMsgId: "move_executed:p-sched",
        result: "closed",
      },
    ]);
    expect(report.unexplained).toEqual([{ proposalId: "p-unexp", stakedNodeId: 9 }]);
    expect(report.errors).toEqual([{ accountId: "0.0.99990205", error: expect.stringContaining("404") }]);
    expect(m.states.get("p-unexp")).toBe("open");
    expect(m.states.get("p-404")).toBe("open");

    expect(m.execs.get("p-failed")).toEqual({
      txId: `0.0.99990202-${at(PD, 10) - 10}-000000000`,
      result: "INSUFFICIENT_PAYER_BALANCE",
      confirmedPd: null,
      path: "direct",
    });
    expect(m.execs.get("p-sched")).toMatchObject({ result: "SUCCESS", confirmedPd: PD, path: "schedule" });
    expect([...m.outbox.keys()]).toEqual(["move_executed:p-sched"]);
    const audit = new Map(m.audit.map((a) => [a.proposalId, a.audit]));
    expect(audit.get("p-sched")).toMatchObject({ actor: "test", detail: { memo: "proposal-id" } });
    expect(audit.get("p-else")?.detail).toMatchObject({
      reason: "moved-elsewhere",
      manualMove: { path: "manual", toNode: 9, result: "SUCCESS" },
    });
    expect(audit.get("p-del")?.detail).toMatchObject({
      reason: "account-deleted",
      manualMove: { toNode: null },
    });
    expect(audit.get("p-late")?.detail).toMatchObject({ lateManualMove: { toNode: 5 } });
  });

  it("reads each account once for proposals of several periods, from the oldest period", async () => {
    const { mirror, log } = replayMirror([{ account: handAccount("0.0.99990201", 20) }]);
    const m = memoryStore([
      row({ id: "p-1", pd: PD - 1, accountId: "0.0.99990201", expiresAt: date(closeOf(PD + 5)) }),
      row({ id: "p-2", pd: PD, accountId: "0.0.99990201" }),
    ]);
    const report = await runReconcile(
      { mirror, store: m.store, holderRef: accountIdHolderRef },
      { now: date(at(PD, 12)) },
    );
    expect(report.open).toEqual(["p-1", "p-2"]);
    expect(log).toEqual([
      "/api/v1/accounts/0.0.99990201?transactions=false",
      accountUpdatesPath("0.0.99990201", periodStartSeconds(PD - 1)),
    ]);
  });

  it("refuses a short salt", () => {
    expect(() => saltedHolderRef("short")).toThrow(/16/);
  });
});

const ownerUrl = process.env["TEST_MIGRATION_DATABASE_URL"];
const appUrl = process.env["TEST_DATABASE_URL"];
const PREFIX = "test-rcj:";
const LIVE_ACCOUNTS = ["0.0.99990301", "0.0.99990302"];

describe.skipIf(!ownerUrl || !appUrl)("runReconcile (live database)", () => {
  let conn: ReturnType<typeof createDb>;
  let owner: ReturnType<typeof createDb>;
  const PD = 99970;
  const clean = async () => {
    await conn.db.delete(executions).where(like(executions.proposalId, `${PREFIX}%`));
    await conn.db.delete(ledgerOutbox).where(like(ledgerOutbox.msgId, `move_executed:${PREFIX}%`));
    await conn.db.delete(proposals).where(like(proposals.id, `${PREFIX}%`));
    await conn.db.delete(clients).where(inArray(clients.accountId, LIVE_ACCOUNTS));
    await owner.db.delete(auditLog).where(like(auditLog.entityId, `${PREFIX}%`));
  };
  const proposal = (id: string, accountId: string) => ({
    id: `${PREFIX}${id}`,
    pd: PD,
    accountId,
    fromNode: 20,
    toNode: 5,
    stake: 9_007_199_254_740_993n,
    rFrom: 0n,
    rTo: 1n,
    gainDay: 1n,
    forfeit: 1n,
    algo: "wf-v1.0.0",
    snapshotSha: "cd".repeat(32),
    expiresAt: date(closeOf(PD)),
  });

  beforeAll(async () => {
    await migrateDatabase(ownerUrl ?? "");
    conn = createDb(appUrl ?? "");
    owner = createDb(ownerUrl ?? "");
    await clean();
    await conn.db.insert(clients).values(
      LIVE_ACCOUNTS.map((accountId) => ({
        accountId,
        walletKind: "hashpack" as const,
        optHashInLedger: false,
      })),
    );
    await conn.db
      .insert(proposals)
      .values([proposal("exec", LIVE_ACCOUNTS[0] ?? ""), proposal("exp", LIVE_ACCOUNTS[1] ?? "")]);
  });
  afterAll(async () => {
    await clean();
    await conn.close();
    await owner.close();
  });

  it("closes, records and queues in Postgres, and a second run changes nothing", async () => {
    const { mirror } = replayMirror([
      {
        account: handAccount(LIVE_ACCOUNTS[0] ?? "", 5),
        updates: txPage([
          { at: at(PD, 9), account: LIVE_ACCOUNTS[0] ?? "", memo: `restaker:move:${PREFIX}exec` },
        ]),
      },
      { account: handAccount(LIVE_ACCOUNTS[1] ?? "", 20) },
    ]);
    // Only this test's proposals: other rows in a shared database are not ours to close.
    const base = dbReconcileStore(conn.db);
    const store: ReconcileStore = {
      ...base,
      listOpenProposals: async () =>
        (await listOpenProposals(conn.db)).filter((p) => p.id.startsWith(PREFIX)),
    };
    const deps = { mirror, store, holderRef: accountIdHolderRef };
    const report = await runReconcile(deps, { now: date(at(PD + 1, 0) + 600) });
    expect(report.closed).toEqual([
      expect.objectContaining({
        proposalId: `${PREFIX}exec`,
        state: "executed",
        path: "direct",
        result: "closed",
      }),
      { proposalId: `${PREFIX}exp`, state: "expired", result: "closed" },
    ]);

    expect(await getExecution(conn.db, `${PREFIX}exec`)).toEqual({
      txId: `${LIVE_ACCOUNTS[0]}-${at(PD, 9) - 10}-000000000`,
      result: "SUCCESS",
      confirmedPd: PD,
      path: "direct",
    });
    const states = await conn.db
      .select({ id: proposals.id, state: proposals.state })
      .from(proposals)
      .where(like(proposals.id, `${PREFIX}%`));
    expect(Object.fromEntries(states.map((s) => [s.id, s.state]))).toEqual({
      [`${PREFIX}exec`]: "executed",
      [`${PREFIX}exp`]: "expired",
    });
    const [msg] = await conn.db
      .select()
      .from(ledgerOutbox)
      .where(eq(ledgerOutbox.msgId, `move_executed:${PREFIX}exec`));
    expect(decodeLedgerMessage(msg?.payload ?? "")).toMatchObject({
      t: "move_executed",
      pd: PD,
      c: LIVE_ACCOUNTS[0],
      from: 20,
      to: 5,
      dec: `${PREFIX}exec`,
    });
    expect(msg?.state).toBe("pending");

    const again = await runReconcile(deps, { now: date(at(PD + 1, 1) + 600) });
    expect(again).toMatchObject({ proposals: 0, closed: [] });
    const audits = await conn.db
      .select()
      .from(auditLog)
      .where(like(auditLog.entityId, `${PREFIX}%`));
    expect(audits.map((a) => a.action).sort()).toEqual(["reconcile:executed", "reconcile:expired"]);
  });
});
