import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { LedgerMessageSchema } from "./ledger/messages.ts";
import { parseMirrorJson } from "./mirror/json.ts";
import type { Account } from "./mirror/schemas.ts";
import { AccountSchema } from "./mirror/schemas.ts";
import type { AccountUpdate, OpenProposal } from "./reconcile.ts";
import {
  accountUpdates,
  MirrorTransactionsPageSchema,
  moveMemoMatch,
  reconcile,
  reconcileProposal,
} from "./reconcile.ts";
import { STAKE_MOVE_MEMO } from "./stake-move.ts";
import { periodStartSeconds } from "./units.ts";

const PD_DIR = join(import.meta.dirname, "..", "test", "fixtures", "mainnet", "pd-20792");
/** Real mirror response (recorded 2026-12-05): the latest successful CRYPTOUPDATEACCOUNT of 0.0.10928850. */
const UPDATE_FILE = join(
  import.meta.dirname,
  "..",
  "test",
  "fixtures",
  "mainnet",
  "account-updates",
  "cryptoupdateaccount-0.0.10928850.json",
);

const mirror = (path: string) => parseMirrorJson(readFileSync(path, "utf8"));
const account = (id: string): Account => AccountSchema.parse(mirror(join(PD_DIR, `account-${id}.json`)));
const updatesFrom = (path: string): AccountUpdate[] =>
  accountUpdates(MirrorTransactionsPageSchema.parse(mirror(path)).transactions);

const removedNodeHolder = account("0.0.10223690"); // node 27, removed
const dailyPaid = account("0.0.10928850"); // node 20
const realUpdates = updatesFrom(UPDATE_FILE);

/** 23:45 UTC of a period: the signing window closes (build plan Section 3.3). */
const closeOf = (pd: number) => periodStartSeconds(pd) + 23 * 3600 + 45 * 60;
/** When the pd-20792 account fixtures were fetched: 2026-12-05T14:08:41Z. */
const FETCHED = Date.parse("2026-12-05T14:08:41Z") / 1000;

const proposal = (
  over: Partial<OpenProposal> & Pick<OpenProposal, "id" | "pd" | "accountId">,
): OpenProposal => ({
  fromNode: 27,
  toNode: 5,
  state: "open",
  expiresAt: closeOf(over.pd),
  ...over,
});

describe("mirror account updates", () => {
  it("reads the real CRYPTOUPDATEACCOUNT of 0.0.10928850 (empty memo, 2026-11-11)", () => {
    expect(realUpdates).toEqual([
      {
        transactionId: "0.0.10928850-1794416860-000000000",
        consensusTimestamp: "1794416882.861554909",
        accountId: "0.0.10928850",
        result: "SUCCESS",
        memo: "",
        scheduled: false,
      },
    ]);
  });

  it("drops other transaction types (the real NODESTAKEUPDATE of period 20792)", () => {
    const page = MirrorTransactionsPageSchema.parse(mirror(join(PD_DIR, "nodestakeupdate.json")));
    expect(page.transactions[0]?.name).toBe("NODESTAKEUPDATE");
    expect(accountUpdates(page.transactions)).toEqual([]);
  });

  it("matches the per-proposal memo and the generic v1 memo only", () => {
    expect(moveMemoMatch(STAKE_MOVE_MEMO, "p-1")).toBe("v1");
    expect(moveMemoMatch("restaker:move:p-1", "p-1")).toBe("proposal-id");
    expect(moveMemoMatch("restaker:move:p-2", "p-1")).toBe("none");
    expect(moveMemoMatch("restaker:move:v2", "p-1")).toBe("none");
    expect(moveMemoMatch("", "p-1")).toBe("none");
  });
});

describe("reconcileProposal on real mainnet accounts", () => {
  it("0.0.10223690 still on removed node 27 during the day: open, no transactions needed", () => {
    const p = proposal({ id: "p-27", pd: 20792, accountId: "0.0.10223690" });
    expect(reconcileProposal(p, removedNodeHolder, undefined, FETCHED)).toEqual({
      kind: "open",
      proposalId: "p-27",
      state: "open",
      failedAttempts: [],
    });
    expect(reconcileProposal({ ...p, state: "signed" }, removedNodeHolder, undefined, FETCHED)).toMatchObject(
      {
        kind: "open",
        state: "signed",
      },
    );
  });

  it("0.0.10223690 still on node 27 after 23:45 UTC: expired", () => {
    const p = proposal({ id: "p-27", pd: 20792, accountId: "0.0.10223690" });
    expect(reconcileProposal(p, removedNodeHolder, undefined, closeOf(20792))).toMatchObject({
      kind: "open",
    });
    expect(reconcileProposal(p, removedNodeHolder, [], closeOf(20792) + 1)).toEqual({
      kind: "expired",
      proposalId: "p-27",
      state: "expired",
      failedAttempts: [],
      manualMove: undefined,
    });
  });

  it("0.0.10928850 on target node 20 by an update without our memo: executed, path manual, move_executed", () => {
    const p = proposal({ id: "p-20", pd: 20768, accountId: "0.0.10928850", fromNode: 3, toNode: 20 });
    const r = reconcileProposal(p, dailyPaid, realUpdates, FETCHED);
    expect(r).toMatchObject({
      kind: "executed",
      state: "executed",
      path: "manual",
      memo: "none",
      confirmedPd: 20768, // 2026-11-11 17:08:02 UTC: day D, forfeited
      firstRewardedPeriod: 20769,
      firstPayablePeriod: 20770,
      tx: { transactionId: "0.0.10928850-1794416860-000000000" },
    });
    if (r.kind !== "executed") throw new Error("not executed");
    expect(LedgerMessageSchema.parse(r.event)).toEqual({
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
  });

  it("uses the ledger holder reference when the holder opted into a salted hash", () => {
    const p = proposal({
      id: "p-20",
      pd: 20768,
      accountId: "0.0.10928850",
      fromNode: 3,
      toNode: 20,
      ledgerHolder: "h:0123456789abcdef",
    });
    const r = reconcileProposal(p, dailyPaid, realUpdates, FETCHED);
    expect(r.kind === "executed" && r.event.c).toBe("h:0123456789abcdef");
    // The holder's transaction ID would re-identify them, so it is left out of the public event...
    expect(r.kind === "executed" && "tx" in r.event).toBe(false);
    // ...but the reconciler still has it privately in the outcome.
    expect(r.kind === "executed" && r.tx.transactionId).toBe("0.0.10928850-1794416860-000000000");
  });

  it("publishes the transaction ID when the holder is published by account ID", () => {
    const p = proposal({ id: "p-20", pd: 20768, accountId: "0.0.10928850", fromNode: 3, toNode: 20 });
    const r = reconcileProposal(p, dailyPaid, realUpdates, FETCHED);
    expect(r.kind === "executed" && r.event.tx).toBe("0.0.10928850-1794416860-000000000");
  });

  it("node changed but no transactions given: asks for them", () => {
    const p = proposal({ id: "p-20", pd: 20768, accountId: "0.0.10928850", fromNode: 3, toNode: 20 });
    expect(reconcileProposal(p, dailyPaid, undefined, FETCHED)).toEqual({
      kind: "needs-data",
      proposalId: "p-20",
      need: "transactions",
    });
  });

  it("0.0.10928850 moved to node 20 when the proposal said 21: superseded (rejected), manual move recorded", () => {
    const p = proposal({ id: "p-21", pd: 20768, accountId: "0.0.10928850", fromNode: 3, toNode: 21 });
    expect(reconcileProposal(p, dailyPaid, realUpdates, FETCHED)).toMatchObject({
      kind: "superseded",
      state: "rejected",
      reason: "moved-elsewhere",
      manualMove: { toNode: 20, tx: { transactionId: "0.0.10928850-1794416860-000000000" } },
    });
  });

  it("the change landed after the proposal expired: expired, with the late manual move", () => {
    const p = proposal({ id: "p-late", pd: 20767, accountId: "0.0.10928850", fromNode: 3, toNode: 20 });
    expect(reconcileProposal(p, dailyPaid, realUpdates, FETCHED)).toMatchObject({
      kind: "expired",
      state: "expired",
      manualMove: { toNode: 20, tx: { consensusTimestamp: "1794416882.861554909" } },
    });
  });

  it("updates before the proposal's period are ignored: the node change is unexplained", () => {
    const p = proposal({ id: "p-after", pd: 20769, accountId: "0.0.10928850", fromNode: 3, toNode: 20 });
    expect(reconcileProposal(p, dailyPaid, realUpdates, FETCHED)).toEqual({
      kind: "unexplained",
      proposalId: "p-after",
      stakedNodeId: 20,
    });
  });

  it("updates of another account are ignored", () => {
    const p = proposal({ id: "p-27", pd: 20768, accountId: "0.0.10223690", fromNode: 3, toNode: 27 });
    expect(reconcileProposal(p, removedNodeHolder, realUpdates, FETCHED)).toMatchObject({
      kind: "unexplained",
    });
  });

  it("no account state: asks for it", () => {
    const p = proposal({ id: "p-x", pd: 20792, accountId: "0.0.10223690" });
    expect(reconcileProposal(p, undefined, undefined, FETCHED)).toEqual({
      kind: "needs-data",
      proposalId: "p-x",
      need: "account",
    });
  });
});

describe("reconcile", () => {
  it("decides every proposal in input order, emits one move_executed per execution, and is deterministic", () => {
    const input = {
      proposals: [
        proposal({ id: "p-27", pd: 20792, accountId: "0.0.10223690" }),
        proposal({ id: "p-20", pd: 20768, accountId: "0.0.10928850", fromNode: 3, toNode: 20 }),
      ],
      accounts: new Map([
        ["0.0.10223690", removedNodeHolder],
        ["0.0.10928850", dailyPaid],
      ]),
      updates: new Map([["0.0.10928850", realUpdates]]),
      now: FETCHED,
    };
    const r = reconcile(input);
    expect(r.outcomes.map((o) => [o.proposalId, o.kind])).toEqual([
      ["p-27", "open"],
      ["p-20", "executed"],
    ]);
    expect(r.events.map((e) => e.dec)).toEqual(["p-20"]);
    expect(reconcile(input)).toEqual(r);
  });
});
