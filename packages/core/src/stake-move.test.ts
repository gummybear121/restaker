import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { base64ToBytes, bytesToBase64 } from "./base64.ts";
import type { PreparedStakeMove, StakeMoveIntent } from "./stake-move.ts";
import {
  PreparedStakeMoveSchema,
  ProposalIdSchema,
  STAKE_MOVE_BACKDATE_SECONDS,
  STAKE_MOVE_MEMO_MAX_BYTES,
  StakeMoveParamsSchema,
  stakeMoveExpiresAt,
  stakeMoveParamsAt,
  stakeMoveProblems,
  stakeMoveProposalMemo,
  stakeMoveTransactionId,
} from "./stake-move.ts";

const fixture = JSON.parse(
  readFileSync(
    join(import.meta.dirname, "..", "test", "fixtures", "stake-move", "testnet-prepared.json"),
    "utf8",
  ),
) as { recordedAt: string; request: StakeMoveIntent; prepared: PreparedStakeMove };
const { prepared, request: intent } = fixture;
const recordedAt = new Date(fixture.recordedAt);
const secondsAfter = (s: number) => new Date(recordedAt.getTime() + s * 1000);

describe("the committed fixture", () => {
  it("is a valid prepared move with no problems at the time it was recorded", () => {
    expect(PreparedStakeMoveSchema.parse(prepared)).toEqual(prepared);
    expect(stakeMoveProblems(prepared, intent, recordedAt)).toEqual([]);
  });
});

describe("stakeMoveProblems", () => {
  it("flags a move that is not the one the holder asked for", () => {
    expect(stakeMoveProblems(prepared, { ...intent, holder: "0.0.99" }, recordedAt)).toEqual([
      "holder is 0.0.1234, expected 0.0.99",
    ]);
    expect(stakeMoveProblems(prepared, { ...intent, targetNodeId: 4 }, recordedAt)).toEqual([
      "target node is 3, expected 4",
    ]);
    expect(stakeMoveProblems(prepared, { ...intent, network: "mainnet" }, recordedAt)).toEqual([
      "network is testnet, expected mainnet",
    ]);
  });

  it("flags a transaction ID or expiry that does not follow from the params", () => {
    const p = { ...prepared, transactionId: "0.0.1234@1.000000000", expiresAt: "2030-01-01T00:00:00.000Z" };
    expect(stakeMoveProblems(p, intent, recordedAt)).toEqual([
      `transactionId is 0.0.1234@1.000000000, params give ${prepared.transactionId}`,
      `expiresAt is 2030-01-01T00:00:00.000Z, params give ${prepared.expiresAt}`,
    ]);
  });

  it("checks the time window", () => {
    const window = 180 - STAKE_MOVE_BACKDATE_SECONDS;
    expect(stakeMoveProblems(prepared, intent, secondsAfter(window - 16))).toEqual([]);
    expect(stakeMoveProblems(prepared, intent, secondsAfter(window - 10))).toEqual([
      "expires in under 15 s; prepare it again",
    ]);
    expect(stakeMoveProblems(prepared, intent, secondsAfter(window))).toEqual(["expired"]);
    expect(stakeMoveProblems(prepared, intent, secondsAfter(-45))).toEqual([
      "validStart is more than 30 s in the future",
    ]);
  });

  it.each([
    ["a fee above the cap", { params: { ...prepared.params, maxFeeTinybar: "10000001" } }],
    ["a float fee", { params: { ...prepared.params, maxFeeTinybar: "1e7" } }],
    ["another memo", { params: { ...prepared.params, memo: "restaker:move:v2" } }],
    ["another valid duration", { params: { ...prepared.params, validDurationSeconds: 120 } }],
    ["an extra params field", { params: { ...prepared.params, hooksToCreate: [] } }],
    ["an extra top-level field", { signatures: [] }],
    ["bytes that are not base64", { bytes: "not base64!" }],
  ])("refuses %s", (_label, change) => {
    const problems = stakeMoveProblems({ ...prepared, ...change }, intent, recordedAt);
    expect(problems.length).toBeGreaterThan(0);
    expect(problems[0]).toMatch(/^invalid prepared move/);
  });
});

describe("stakeMoveParamsAt", () => {
  it("backdates validStart and keeps the clock's milliseconds as nanos", () => {
    const p = stakeMoveParamsAt(
      { holder: "0.0.1234", targetNodeId: 0, submitNodeAccountId: "0.0.3" },
      new Date("2026-12-05T18:00:00.007Z"),
    );
    expect(p.validStart).toEqual({ seconds: 1796493590, nanos: 7_000_000 });
    expect(stakeMoveTransactionId(p)).toBe("0.0.1234@1796493590.007000000");
    expect(stakeMoveExpiresAt(p)).toBe("2026-12-05T18:02:50.007Z");
    expect(p.maxFeeTinybar).toBe("10000000");
    expect(p.memo).toBe("restaker:move:v1");
    expect(p.validDurationSeconds).toBe(180);
  });

  it("builds a proposal move: memo restaker:move:<id>, valid for 120 s", () => {
    const p = stakeMoveParamsAt(
      {
        holder: "0.0.1234",
        targetNodeId: 3,
        submitNodeAccountId: "0.0.6",
        memo: stakeMoveProposalMemo("pd20792-0_0_1234"),
      },
      new Date("2026-12-05T18:00:00.007Z"),
    );
    expect(p.memo).toBe("restaker:move:pd20792-0_0_1234");
    expect(p.validDurationSeconds).toBe(120);
    expect(stakeMoveExpiresAt(p)).toBe("2026-12-05T18:01:50.007Z");
  });

  it("refuses a duration that does not go with the memo", () => {
    const move = { holder: "0.0.1234", targetNodeId: 3, submitNodeAccountId: "0.0.6" };
    const at = new Date("2026-12-05T18:00:00Z");
    expect(() => stakeMoveParamsAt({ ...move, validDurationSeconds: 120 }, at)).toThrow(/180 s/);
    expect(() =>
      stakeMoveParamsAt({ ...move, memo: "restaker:move:p-1", validDurationSeconds: 180 }, at),
    ).toThrow(/120 s/);
    expect(
      stakeMoveParamsAt({ ...move, memo: "restaker:move:p-1", validDurationSeconds: 120 }, at).memo,
    ).toBe("restaker:move:p-1");
  });
});

describe("proposal memos", () => {
  const params = (memo: string, validDurationSeconds = 120) =>
    StakeMoveParamsSchema.safeParse({ ...prepared.params, memo, validDurationSeconds }).success;

  it("accepts restaker:move:<id> for IDs of 1 to 64 characters from [A-Za-z0-9_-]", () => {
    expect(params("restaker:move:p")).toBe(true);
    expect(params("restaker:move:AZaz09_-")).toBe(true);
    expect(params("restaker:move:v1x")).toBe(true);
    expect(params("restaker:move:v")).toBe(true);
    const longest = stakeMoveProposalMemo("x".repeat(64));
    expect(params(longest)).toBe(true);
    expect(new TextEncoder().encode(longest).length).toBeLessThanOrEqual(STAKE_MOVE_MEMO_MAX_BYTES);
  });

  it.each([
    ["an empty ID", "restaker:move:"],
    ["a 65-character ID", `restaker:move:${"x".repeat(65)}`],
    ["a dot", "restaker:move:0.0.1234"],
    ["a space", "restaker:move:p 1"],
    ["a non-ASCII ID", "restaker:move:pé"],
    ["a reserved version tag", "restaker:move:v2"],
    ["another prefix", "restaker:moves:p-1"],
    ["a trailing newline", "restaker:move:p-1\n"],
  ])("refuses %s", (_label, memo) => {
    expect(params(memo)).toBe(false);
  });

  it("refuses IDs that cannot go in a memo", () => {
    expect(ProposalIdSchema.safeParse("v1").success).toBe(false);
    expect(ProposalIdSchema.safeParse("v12").success).toBe(false);
    expect(() => stakeMoveProposalMemo("0.0.1234")).toThrow();
    expect(() => stakeMoveProposalMemo("")).toThrow();
  });

  it("pairs the memo with its duration: generic memo 180 s, proposal memo 120 s", () => {
    expect(params("restaker:move:v1", 180)).toBe(true);
    expect(params("restaker:move:v1", 120)).toBe(false);
    expect(params("restaker:move:p-1", 180)).toBe(false);
    expect(params("restaker:move:p-1", 150)).toBe(false);
  });
});

describe("stakeMoveProblems with an expected memo", () => {
  const proposalMove = {
    ...prepared,
    params: { ...prepared.params, memo: "restaker:move:p-1", validDurationSeconds: 120 as const },
  };
  const proposalPrepared = { ...proposalMove, expiresAt: stakeMoveExpiresAt(proposalMove.params) };

  it("accepts a proposal move when the client expects that proposal's memo", () => {
    expect(stakeMoveProblems(proposalPrepared, { ...intent, memo: "restaker:move:p-1" }, recordedAt)).toEqual(
      [],
    );
  });

  it("refuses a proposal move where the generic memo or another proposal is expected", () => {
    expect(stakeMoveProblems(proposalPrepared, intent, recordedAt)).toEqual([
      "memo is restaker:move:p-1, expected restaker:move:v1",
    ]);
    expect(stakeMoveProblems(proposalPrepared, { ...intent, memo: "restaker:move:p-2" }, recordedAt)).toEqual(
      ["memo is restaker:move:p-1, expected restaker:move:p-2"],
    );
    expect(stakeMoveProblems(prepared, { ...intent, memo: "restaker:move:p-1" }, recordedAt)).toEqual([
      "memo is restaker:move:v1, expected restaker:move:p-1",
    ]);
  });

  it("closes a 120 s move's window 60 s before a 180 s one", () => {
    const at = (s: number) => new Date(recordedAt.getTime() + s * 1000);
    const expect1 = { ...intent, memo: "restaker:move:p-1" };
    const window = 120 - STAKE_MOVE_BACKDATE_SECONDS;
    expect(stakeMoveProblems(proposalPrepared, expect1, at(window - 16))).toEqual([]);
    expect(stakeMoveProblems(proposalPrepared, expect1, at(window - 10))).toEqual([
      "expires in under 15 s; prepare it again",
    ]);
    expect(stakeMoveProblems(proposalPrepared, expect1, at(window))).toEqual(["expired"]);
  });
});

describe("base64", () => {
  it("round-trips the fixture bytes and matches Node's encoder", () => {
    const bytes = base64ToBytes(prepared.bytes);
    expect(bytesToBase64(bytes)).toBe(prepared.bytes);
    expect(Buffer.from(bytes).toString("base64")).toBe(prepared.bytes);
    const big = new Uint8Array(100_000).map((_, i) => i % 251);
    expect(bytesToBase64(big)).toBe(Buffer.from(big).toString("base64"));
  });
});
