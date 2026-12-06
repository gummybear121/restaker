import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { PreparedStakeMove, StakeMoveParams } from "@restaker/core";
import { stakeMoveParamsAt, stakeMoveProposalMemo } from "@restaker/core";
import { decodeTransactionList } from "../test/decode-body.ts";
import { buildHookedStakeMove } from "../test/hostile-stake-move.ts";
import { buildStakeMove, prepareStakeMove } from "./stake-move.ts";

const params: StakeMoveParams = stakeMoveParamsAt(
  { holder: "0.0.1234", targetNodeId: 2, submitNodeAccountId: "0.0.5" },
  new Date("2026-12-05T18:00:00.123Z"),
);

describe("buildStakeMove (SDK 2.90.1)", () => {
  it("encodes exactly one transaction whose body sets only the move fields", () => {
    const { bodies, sigMaps } = decodeTransactionList(buildStakeMove(params));
    expect(bodies).toHaveLength(1);
    expect(sigMaps).toEqual([{}]);
    expect(bodies[0]).toEqual({
      transactionID: {
        accountID: { accountNum: "1234" },
        transactionValidStart: { seconds: String(params.validStart.seconds), nanos: params.validStart.nanos },
      },
      nodeAccountID: { accountNum: "5" },
      transactionFee: "10000000",
      transactionValidDuration: { seconds: "180" },
      memo: "restaker:move:v1",
      cryptoUpdateAccount: { accountIDToUpdate: { accountNum: "1234" }, stakedNodeId: "2" },
    });
  });

  it("keeps staking to node 0 on the wire (oneof member with a zero value)", () => {
    const { bodies } = decodeTransactionList(buildStakeMove({ ...params, targetNodeId: 0 }));
    expect(bodies[0]?.["cryptoUpdateAccount"]).toEqual({
      accountIDToUpdate: { accountNum: "1234" },
      stakedNodeId: "0",
    });
  });

  it("is deterministic", () => {
    expect(buildStakeMove(params)).toBe(buildStakeMove(structuredClone(params)));
  });

  it("refuses params outside the move schema", () => {
    expect(() => buildStakeMove({ ...params, maxFeeTinybar: "10000001" })).toThrow(/cap/);
    expect(() => buildStakeMove({ ...params, memo: "x" } as unknown as StakeMoveParams)).toThrow();
    expect(() => buildStakeMove({ ...params, hooks: [] } as unknown as StakeMoveParams)).toThrow();
  });

  it("prepares a move whose ID and expiry follow from the params", () => {
    const p = prepareStakeMove("testnet", params);
    expect(p.transactionId).toBe(`0.0.1234@${params.validStart.seconds}.123000000`);
    expect(p.expiresAt).toBe("2026-12-05T18:02:50.123Z");
  });
});

describe("a move for a stored proposal (Phase 2 task C1)", () => {
  const proposalParams = stakeMoveParamsAt(
    {
      holder: "0.0.1234",
      targetNodeId: 2,
      submitNodeAccountId: "0.0.5",
      memo: stakeMoveProposalMemo("pd20793-0_0_1234"),
    },
    new Date("2026-12-05T18:00:00.123Z"),
  );

  it("carries memo restaker:move:<id> and a 120 s valid duration, and nothing else new", () => {
    expect(proposalParams.validDurationSeconds).toBe(120);
    const { bodies, sigMaps } = decodeTransactionList(buildStakeMove(proposalParams));
    expect(bodies).toHaveLength(1);
    expect(sigMaps).toEqual([{}]);
    expect(bodies[0]).toEqual({
      transactionID: {
        accountID: { accountNum: "1234" },
        transactionValidStart: {
          seconds: String(proposalParams.validStart.seconds),
          nanos: proposalParams.validStart.nanos,
        },
      },
      nodeAccountID: { accountNum: "5" },
      transactionFee: "10000000",
      transactionValidDuration: { seconds: "120" },
      memo: "restaker:move:pd20793-0_0_1234",
      cryptoUpdateAccount: { accountIDToUpdate: { accountNum: "1234" }, stakedNodeId: "2" },
    });
  });

  it("expires 120 s after validStart", () => {
    expect(prepareStakeMove("testnet", proposalParams).expiresAt).toBe("2026-12-05T18:01:50.123Z");
  });

  it("refuses a proposal memo with the generic 180 s duration", () => {
    expect(() => buildStakeMove({ ...proposalParams, validDurationSeconds: 180 })).toThrow(/120 s/);
  });
});

describe("the hostile variant used by the web app's safety test", () => {
  it("really carries a hook creation, and differs from the honest bytes", () => {
    const hostile = buildHookedStakeMove(params);
    expect(hostile).not.toBe(buildStakeMove(params));
    const body = decodeTransactionList(hostile).bodies[0];
    const update = body?.["cryptoUpdateAccount"] as Record<string, unknown>;
    expect(update["hookCreationDetails"]).toHaveLength(1);
    expect(update["stakedNodeId"]).toBe("2");
  });
});

describe("the committed fixture (packages/core/test/fixtures/stake-move)", () => {
  const fixture = JSON.parse(
    readFileSync(
      join(
        import.meta.dirname,
        "..",
        "..",
        "core",
        "test",
        "fixtures",
        "stake-move",
        "testnet-prepared.json",
      ),
      "utf8",
    ),
  ) as {
    prepared: PreparedStakeMove;
    hostileBytes: string;
    vectors: { params: StakeMoveParams; bytes: string }[];
  };

  it("edge-case vectors still build to their recorded bytes (SDK 2.90.1 drift check)", () => {
    expect(fixture.vectors.length).toBeGreaterThan(0);
    for (const v of fixture.vectors) expect(buildStakeMove(v.params)).toBe(v.bytes);
  });

  it("hostile bytes still come from the fixture params plus one hook (SDK 2.90.1 drift check)", () => {
    expect(buildHookedStakeMove(fixture.prepared.params)).toBe(fixture.hostileBytes);
  });

  it("prepared bytes decode to exactly the move fields", () => {
    const body = decodeTransactionList(fixture.prepared.bytes).bodies[0];
    expect(Object.keys(body ?? {})).toEqual([
      "transactionID",
      "nodeAccountID",
      "transactionFee",
      "transactionValidDuration",
      "memo",
      "cryptoUpdateAccount",
    ]);
    expect(body?.["cryptoUpdateAccount"]).toEqual({
      accountIDToUpdate: { accountNum: "1234" },
      stakedNodeId: "3",
    });
  });
});

describe("the committed proposal fixture (testnet-proposal-prepared.json)", () => {
  const fixture = JSON.parse(
    readFileSync(
      join(
        import.meta.dirname,
        "..",
        "..",
        "core",
        "test",
        "fixtures",
        "stake-move",
        "testnet-proposal-prepared.json",
      ),
      "utf8",
    ),
  ) as { prepared: PreparedStakeMove; vectors: { params: StakeMoveParams; bytes: string }[] };

  it("prepared move and vectors still build to their recorded bytes (SDK 2.90.1 drift check)", () => {
    expect(prepareStakeMove("testnet", fixture.prepared.params)).toEqual(fixture.prepared);
    expect(fixture.vectors.length).toBeGreaterThan(0);
    for (const v of fixture.vectors) expect(buildStakeMove(v.params)).toBe(v.bytes);
  });

  it("decodes with the proposal memo and a 120 s duration", () => {
    const body = decodeTransactionList(fixture.prepared.bytes).bodies[0];
    expect(body?.["memo"]).toBe(fixture.prepared.params.memo);
    expect(fixture.prepared.params.memo).toMatch(/^restaker:move:(?!v1$)/);
    expect(body?.["transactionValidDuration"]).toEqual({ seconds: "120" });
  });
});
