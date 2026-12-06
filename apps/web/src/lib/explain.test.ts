import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  AccountSchema,
  allocateWfV1,
  buildDecisionFacts,
  buildSnapshot,
  checkAccount,
  type CheckResult,
  explanationProblems,
  parseMirrorJson,
  templateExplanation,
  toWire,
  type Wire,
} from "@restaker/core";
import { checkFromWire, explainPick, parseWireBigint, pickFacts, pickFromCheck } from "./explain.ts";

// Real archived mainnet period 20792 (2026-12-05), as in golden.test.ts.
const DIR = join(import.meta.dirname, "../../../../packages/core/test/fixtures/mainnet/pd-20792");
const read = (f: string) => readFileSync(join(DIR, f), "utf8");
const pages = readdirSync(DIR)
  .filter((f) => /^network-nodes-\d+\.json$/.test(f))
  .sort((a, b) => Number(/\d+/.exec(a)?.[0]) - Number(/\d+/.exec(b)?.[0]));
const snapshot = buildSnapshot(read("network-stake.json"), pages.map(read));
const account = (id: string) => AccountSchema.parse(parseMirrorJson(read(`account-${id}.json`)));
const HASH = "a".repeat(64);
const IDS = ["0.0.10223690", "0.0.10928850", "0.0.800"];

describe("parseWireBigint", () => {
  it("reads canonical decimal integers exactly, beyond 2^53", () => {
    expect(parseWireBigint("0")).toBe(0n);
    expect(parseWireBigint("1948712696310")).toBe(1_948_712_696_310n);
    expect(parseWireBigint("-150000000")).toBe(-150_000_000n);
    expect(parseWireBigint("79382256905132235")).toBe(79_382_256_905_132_235n);
  });

  it("rejects anything that is not a canonical integer string", () => {
    for (const bad of ["", " 1", "1 ", "01", "-0x1", "0x10", "1e3", "1.0", "1,000", "+1", "-", "NaN"])
      expect(() => parseWireBigint(bad), bad).toThrow(/not a wire integer/);
  });
});

describe("checkFromWire", () => {
  it("restores the engine's check result from its wire form, for real accounts", () => {
    for (const id of IDS) {
      const check = checkAccount(account(id), snapshot);
      const wire = JSON.parse(JSON.stringify(toWire(check))) as Wire<CheckResult>;
      expect(checkFromWire(wire)).toEqual(check);
    }
  });
});

describe("the rule's pick from the check", () => {
  it("0.0.10223690 (removed node 27): the same facts as the wf-v1 allocator's own proposal", () => {
    const check = checkAccount(account("0.0.10223690"), snapshot);
    const pick = pickFromCheck(check, HASH);
    expect(pick).toMatchObject({ fromNode: 27, fromRemoved: true, toNode: check.targets[0]?.nodeId });

    const a = account("0.0.10223690");
    const alloc = allocateWfV1({
      snapshot,
      snapshotHash: HASH,
      clients: [
        {
          clientId: a.account,
          accountId: a.account,
          stakedNodeId: a.staked_node_id,
          stake: a.balance.balance,
          declineReward: a.decline_reward,
        },
      ],
    });
    const proposal = alloc.proposals[0];
    if (!proposal) throw new Error("the allocator made no proposal");
    // Same node and the same rates and amounts; only the tinybar stake is whole HBAR in the check.
    expect(pick).toEqual({ ...proposal, stake: check.stakeHbar * 100_000_000n });
    const fromAllocator = buildDecisionFacts({ check, proposal, snapshotHash: HASH });
    // The only difference: the checker's pick is labelled as such, not as a stored proposal.
    expect(pickFacts(toWire(check), HASH)).toEqual({ ...fromAllocator, checkerPick: true });
    expect(fromAllocator.move).toMatchObject({ toNodeId: 49, toNodeAccountId: "0.0.52" });
  });

  it("the explanation is the template for those facts and passes the guard", () => {
    const wire = toWire(checkAccount(account("0.0.10223690"), snapshot));
    const facts = pickFacts(wire, HASH);
    if (!facts) throw new Error("no facts");
    const explained = explainPick(wire, HASH);
    expect(explained).toEqual(templateExplanation(facts));
    expect(explanationProblems(explained?.explanation, facts)).toEqual([]);
  });

  it("no pick when no node has room (0.0.10928850) or there is no move (0.0.800)", () => {
    for (const id of ["0.0.10928850", "0.0.800"]) {
      const check = checkAccount(account(id), snapshot);
      expect(pickFromCheck(check, HASH)).toBeNull();
      expect(explainPick(toWire(check), HASH)).toBeNull();
    }
    expect(checkAccount(account("0.0.10928850"), snapshot)).toMatchObject({ verdict: "move", targets: [] });
  });
});
