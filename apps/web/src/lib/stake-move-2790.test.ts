import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { AccountUpdateTransaction, Transaction } from "@hiero-ledger/sdk";
import type {
  PreparedStakeMove,
  StakeMoveExpectation,
  StakeMoveIntent,
  StakeMoveParams,
} from "@restaker/core";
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

/** Phase 2 C1: a proposal move (memo restaker:move:<id>, 120 s) recorded with SDK 2.90.1. */
interface ProposalMoveFixture {
  recordedAt: string;
  proposalId: string;
  request: StakeMoveExpectation;
  prepared: PreparedStakeMove;
  vectors: { params: StakeMoveParams; bytes: string }[];
}
const proposalFixture = JSON.parse(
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
      "testnet-proposal-prepared.json",
    ),
    "utf8",
  ),
) as ProposalMoveFixture;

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

describe("a proposal move (memo restaker:move:<id>, valid 120 s)", () => {
  const p = proposalFixture.prepared;
  const pAt = new Date(proposalFixture.recordedAt);
  const expected = proposalFixture.request;

  it("is the shape the fixture claims", () => {
    expect(p.params.memo).toBe(`restaker:move:${proposalFixture.proposalId}`);
    expect(p.params.validDurationSeconds).toBe(120);
    expect(expected.memo).toBe(p.params.memo);
  });

  it("SDK 2.79.0 rebuilds the API's SDK 2.90.1 bytes exactly, for the move and every vector", () => {
    expect(rebuildStakeMove2790(p.params)).toBe(p.bytes);
    expect(proposalFixture.vectors.length).toBeGreaterThan(0);
    for (const v of proposalFixture.vectors) expect(rebuildStakeMove2790(v.params)).toBe(v.bytes);
  });

  it("decodes in SDK 2.79.0 with the proposal memo and a 120 s duration", () => {
    const decoded = Transaction.fromBytes(base64ToBytes(p.bytes));
    expect(decoded.transactionMemo).toBe(p.params.memo);
    expect(decoded.transactionValidDuration).toBe(120);
  });

  it("is accepted when the page expects this proposal's memo", () => {
    expect(verifyPreparedMove(p, expected, pAt)).toEqual({ ok: true, move: p });
  });

  it("is refused where a direct move or another proposal is expected", () => {
    const direct: StakeMoveIntent = {
      network: expected.network,
      holder: expected.holder,
      targetNodeId: expected.targetNodeId,
    };
    expect(verifyPreparedMove(p, direct, pAt)).toEqual({
      ok: false,
      problems: [`memo is ${p.params.memo}, expected restaker:move:v1`],
    });
    expect(verifyPreparedMove(p, { ...expected, memo: "restaker:move:other" }, pAt)).toMatchObject({
      ok: false,
    });
  });

  it("is refused when the bytes carry a different memo than the params", () => {
    // Bytes of the same move for another proposal, with this proposal's params: no rebuild match.
    const other = proposalFixture.vectors.find((v) => v.params.memo !== p.params.memo);
    expect(other).toBeDefined();
    const result = verifyPreparedMove({ ...p, bytes: other?.bytes }, expected, pAt);
    expect(result).toEqual({
      ok: false,
      problems: ["the server's bytes differ from the SDK 2.79.0 rebuild of its params"],
    });
  });

  it("is refused 110 s after it was prepared (120 s minus the 10 s backdate)", () => {
    expect(verifyPreparedMove(p, expected, new Date(pAt.getTime() + 94_000))).toMatchObject({ ok: true });
    expect(verifyPreparedMove(p, expected, new Date(pAt.getTime() + 110_000))).toEqual({
      ok: false,
      problems: ["expired"],
    });
  });

  it("is refused with the generic 180 s duration, which a proposal memo never carries", () => {
    const params = { ...p.params, validDurationSeconds: 180 };
    expect(verifyPreparedMove({ ...p, params }, expected, pAt)).toMatchObject({ ok: false });
  });
});
