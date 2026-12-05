import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { AccountUpdateTransaction, Transaction } from "@hiero-ledger/sdk";
import type { PreparedStakeMove, StakeMoveIntent, StakeMoveParams } from "@restaker/core";
import { base64ToBytes, bytesToBase64 } from "@restaker/core";
import { buildStakeMove2790Raw, rebuildStakeMove2790, verifyPreparedMove } from "./stake-move-2790.ts";

interface MoveFixture {
  recordedAt: string;
  request: StakeMoveIntent;
  prepared: PreparedStakeMove;
  hostileBytes: string;
  vectors: { params: StakeMoveParams; bytes: string }[];
}
const fixture = JSON.parse(
  readFileSync(
    join(
      import.meta.dirname,
      "..",
      "..",
      "..",
      "..",
      "packages",
      "core",
      "test",
      "fixtures",
      "stake-move",
      "testnet-prepared.json",
    ),
    "utf8",
  ),
) as MoveFixture;
const { prepared, request: intent } = fixture;
const at = new Date(fixture.recordedAt);

describe("SDK under test", () => {
  it("is the web app's SDK 2.79.0, which has no hooks API", () => {
    const pkg = JSON.parse(
      readFileSync(
        join(import.meta.dirname, "..", "..", "node_modules", "@hiero-ledger", "sdk", "package.json"),
        "utf8",
      ),
    ) as { version: string };
    expect(pkg.version).toBe("2.79.0");
    expect("addHookToCreate" in AccountUpdateTransaction.prototype).toBe(false);
  });
});

describe("rebuild with SDK 2.79.0 vs the API's SDK 2.90.1 bytes", () => {
  it("is byte-identical for the committed API response", () => {
    expect(rebuildStakeMove2790(prepared.params)).toBe(prepared.bytes);
  });

  it("is byte-identical for every edge-case vector", () => {
    for (const v of fixture.vectors) expect(rebuildStakeMove2790(v.params)).toBe(v.bytes);
  });

  it("needs canonical form: the raw 2.79.0 encoding writes proto3 defaults that 2.90.1 omits", () => {
    const raw = bytesToBase64(buildStakeMove2790Raw(prepared.params));
    expect(raw).not.toBe(prepared.bytes);
    expect(base64ToBytes(raw).length).toBeGreaterThan(base64ToBytes(prepared.bytes).length);
  });
});

describe("verifyPreparedMove", () => {
  it("accepts the committed API response at the time it was prepared", () => {
    expect(verifyPreparedMove(prepared, intent, at)).toEqual({ ok: true, move: prepared });
  });

  it("refuses hooked bytes that SDK 2.79.0 would decode as the same stake move", () => {
    // The hazard: 2.79.0 sees an ordinary move to the same node, from the same payer, with the same ID.
    const decoded = Transaction.fromBytes(base64ToBytes(fixture.hostileBytes));
    expect(decoded).toBeInstanceOf(AccountUpdateTransaction);
    const update = decoded as AccountUpdateTransaction;
    expect(update.accountId?.toString()).toBe(prepared.params.holder);
    expect(update.stakedNodeId?.toString()).toBe(String(prepared.params.targetNodeId));
    expect(update.transactionId?.toString()).toBe(prepared.transactionId);
    expect(update.transactionMemo).toBe(prepared.params.memo);

    // The rule: the rebuild does not match, so the move never reaches a wallet.
    expect(verifyPreparedMove({ ...prepared, bytes: fixture.hostileBytes }, intent, at)).toEqual({
      ok: false,
      problems: ["the server's bytes differ from the SDK 2.79.0 rebuild of its params"],
    });
  });

  it("refuses bytes for a different node even when params and intent agree", () => {
    const params = { ...prepared.params, targetNodeId: 4 };
    const result = verifyPreparedMove({ ...prepared, params }, { ...intent, targetNodeId: 4 }, at);
    expect(result).toMatchObject({ ok: false });
  });

  it("refuses bytes with one byte appended", () => {
    const bytes = base64ToBytes(prepared.bytes);
    const longer = new Uint8Array(bytes.length + 1);
    longer.set(bytes);
    expect(verifyPreparedMove({ ...prepared, bytes: bytesToBase64(longer) }, intent, at)).toMatchObject({
      ok: false,
    });
  });

  it("refuses a move the holder did not ask for, before any rebuild", () => {
    expect(verifyPreparedMove(prepared, { ...intent, targetNodeId: 5 }, at)).toEqual({
      ok: false,
      problems: [`target node is ${prepared.params.targetNodeId}, expected 5`],
    });
  });

  it("refuses an expired move", () => {
    const later = new Date(at.getTime() + 200_000);
    expect(verifyPreparedMove(prepared, intent, later)).toEqual({ ok: false, problems: ["expired"] });
  });
});
