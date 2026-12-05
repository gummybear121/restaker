import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { base64ToBytes, bytesToBase64 } from "./base64.ts";
import type { PreparedStakeMove, StakeMoveIntent } from "./stake-move.ts";
import {
  PreparedStakeMoveSchema,
  STAKE_MOVE_BACKDATE_SECONDS,
  stakeMoveExpiresAt,
  stakeMoveParamsAt,
  stakeMoveProblems,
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
