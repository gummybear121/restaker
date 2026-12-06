import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { loadSnapshotFixture } from "../test/fixtures.ts";
import type { AllocationClient } from "./allocator.ts";
import { allocateWfV1 } from "./allocator.ts";
import type { CheckResult } from "./checker.ts";
import { checkAccount } from "./checker.ts";
import type { DecisionFacts, Explanation } from "./explain.ts";
import {
  buildDecisionFacts,
  chooseExplanation,
  displayApr,
  displayWholeHbar,
  explanationDisclaimer,
  explanationProblems,
  explanationPrompt,
  ExplanationSchema,
  NOT_ADVICE,
  templateExplanation,
} from "./explain.ts";
import { parseMirrorJson } from "./mirror/json.ts";
import type { Account } from "./mirror/schemas.ts";
import { AccountSchema } from "./mirror/schemas.ts";
import { WF_V1_PARAMS } from "./move-economics.ts";
import { buildSnapshot } from "./snapshot.ts";

// Real mainnet period 20792 (2026-12-05): R = 4967.
const DIR = join(import.meta.dirname, "..", "test", "fixtures", "mainnet", "pd-20792");
const raw = loadSnapshotFixture(20792);
const snapshot = buildSnapshot(raw.stake, raw.nodePages);
const snapshotHash = createHash("sha256")
  .update(readFileSync(join(DIR, "manifest.json")))
  .digest("hex");
const account = (id: string): Account =>
  AccountSchema.parse(parseMirrorJson(readFileSync(join(DIR, `account-${id}.json`), "utf8")));
const removed = account("0.0.10223690"); // node_id 27, not in the snapshot
const overCap = account("0.0.10928850"); // node 20 (0.0.23), 793.8M HBAR
const unstaked = account("0.0.800");

const asClient = (a: Account): AllocationClient => ({
  clientId: a.account,
  accountId: a.account,
  stakedNodeId: a.staked_node_id,
  stake: a.balance.balance,
  declineReward: a.decline_reward,
});

/** Check plus the allocator's decision for one account, as the agent would run them. */
function decide(a: Account, params = WF_V1_PARAMS): { check: CheckResult; facts: DecisionFacts } {
  const check = checkAccount(a, snapshot, params);
  const alloc = allocateWfV1({ snapshot, snapshotHash, clients: [asClient(a)], params });
  const proposal = alloc.proposals[0];
  const skipReason = alloc.skipped[0]?.reason;
  const facts = buildDecisionFacts({
    check,
    snapshotHash,
    params,
    ...(proposal ? { proposal } : {}),
    ...(skipReason !== undefined ? { skipReason } : {}),
  });
  return { check, facts };
}

const onNode = (nodeId: number, extra: Partial<Account> = {}): Account => ({
  ...removed,
  staked_node_id: nodeId,
  ...extra,
});

describe("display strings", () => {
  it("formats whole HBAR and APR with bigint only", () => {
    expect(displayWholeHbar(1_074_882n * 4967n * 365n)).toBe("19,487");
    expect(displayWholeHbar(99_999_999n)).toBe("0");
    expect(displayApr(4967n)).toBe("1.81%");
    expect(displayApr(2401n)).toBe("0.87%");
    expect(displayApr(0n)).toBe("0.00%");
  });
});

describe("buildDecisionFacts from real engine output", () => {
  it("0.0.10223690 on removed node 27: check plus wf-v1 proposal to node 49 (0.0.52)", () => {
    const { facts } = decide(removed);
    expect(facts).toMatchObject({
      algoVersion: "wf-v1",
      snapshotHash,
      date: "2026-12-05",
      accountId: "0.0.10223690",
      segment: "removed",
      verdict: "move",
      outcome: "proposed",
      stakeHbar: "1,074,882",
      networkApr: "1.81%",
      currentApr: "0.00%",
      currentNodeId: 27,
      currentNodeAccountId: null,
      lossPerDayHbar: "53",
      lossPerYearHbar: "19,487",
      pendingRewardPhantom: true,
      move: {
        fromNodeId: 27,
        fromNodeRemoved: true,
        toNodeId: 49,
        toNodeAccountId: "0.0.52",
        stakeHbar: "1,074,882",
        newApr: "1.81%",
        dailyGainHbar: "53",
        yearlyGainHbar: "19,487",
        forfeitHbar: "0",
        breakevenDays: "0",
      },
      rules: { horizonDays: "30", minGainMultiple: "5", hysteresis: "2.00%", forfeitDays: "1" },
    });
    // JSON-safe: no bigint anywhere.
    expect(JSON.parse(JSON.stringify(facts))).toEqual(facts);
  });

  it("0.0.10928850 on over-cap node 20: move verdict, skipped as too large", () => {
    const { facts } = decide(overCap);
    expect(facts).toMatchObject({
      segment: "over-cap",
      verdict: "move",
      outcome: "too-large",
      currentNodeAccountId: "0.0.23",
      currentApr: "0.87%",
      eligibleTargets: "0",
      move: null,
    });
  });

  it("works from a proposal alone, and rejects mismatched inputs", () => {
    const alloc = allocateWfV1({ snapshot, snapshotHash, clients: [asClient(removed)] });
    const proposal = alloc.proposals[0];
    expect(proposal).toBeDefined();
    if (!proposal) return;
    const facts = buildDecisionFacts({ proposal });
    expect(facts.segment).toBeNull();
    expect(facts.move?.toNodeAccountId).toBeNull();
    expect(explanationProblems(templateExplanation(facts).explanation, facts)).toEqual([]);

    expect(() => buildDecisionFacts({})).toThrow();
    expect(() => buildDecisionFacts({ check: checkAccount(overCap, snapshot) })).toThrow(/hash/);
    expect(() => buildDecisionFacts({ check: checkAccount(overCap, snapshot), proposal })).toThrow(
      /0.0.10928850/,
    );
  });
});

describe("templateExplanation", () => {
  const stalePeriodStart = "1767225600.000000000"; // 2026-01-01: 338 days before period 20792
  const cases: [string, Account, Partial<DecisionFacts>][] = [
    ["removed, proposed move", removed, { segment: "removed", outcome: "proposed" }],
    ["over-cap, too large", overCap, { segment: "over-cap", outcome: "too-large" }],
    ["stale", onNode(6, { stake_period_start: stalePeriodStart }), { segment: "stale", verdict: "no-gain" }],
    ["watch (node 4, under cap with no room)", onNode(4), { segment: "watch", verdict: "no-gain" }],
    ["declined", { ...removed, decline_reward: true }, { segment: "declined", verdict: "no-gain" }],
    ["not node-staked (0.0.800)", unstaked, { segment: "not-node-staked", verdict: "no-gain" }],
    ["fine (node 6)", onNode(6), { segment: "fine", verdict: "no-gain" }],
    ["below minimum gain (node 5, 0.0.8)", onNode(5), { segment: "over-cap", verdict: "below-min-gain" }],
    ["below hysteresis (node 1, 0.0.4)", onNode(1), { segment: "over-cap", verdict: "below-hysteresis" }],
  ];

  it.each(cases)("%s: schema-valid, passes the guard, comes with the disclaimer", (_name, a, expected) => {
    const { facts } = decide(a);
    expect(facts).toMatchObject(expected);
    const t = templateExplanation(facts);
    expect(ExplanationSchema.parse(t.explanation)).toEqual(t.explanation);
    expect(explanationProblems(t.explanation, facts)).toEqual([]);
    expect(t.disclaimer).toBe(explanationDisclaimer(facts));
    expect(t.disclaimer.startsWith(NOT_ADVICE)).toBe(true);
    expect(t.explanation.summary).toContain(facts.accountId);
    expect(templateExplanation(facts)).toEqual(t); // deterministic
  });

  it("the removed-node text states the loss and the phantom pending reward, and lists its numbers", () => {
    const { explanation: e } = templateExplanation(decide(removed).facts);
    expect(e.summary).toContain("node 27");
    const text = e.steps.join(" ");
    expect(text).toContain("53 HBAR a day, or 19,487 HBAR a year");
    expect(text).toContain("never paid");
    expect(text).toContain("node 49 (0.0.52)");
    expect(text).toContain("Nothing is forfeited");
    expect(e.numbersUsed).toEqual(["27", "0.00", "1.81", "53", "19,487", "1,074,882", "49"]);
  });

  it("the disclaimer carries the date, algo version and snapshot hash", () => {
    expect(explanationDisclaimer(decide(removed).facts)).toBe(
      `${NOT_ADVICE} Figures are estimates from the 2026-12-05 snapshot (wf-v1, snapshot ${snapshotHash}), and node rates change daily.`,
    );
  });

  it("the stale text gives the unpaid days and the 365-day rule", () => {
    const { facts } = decide(onNode(6, { stake_period_start: stalePeriodStart }));
    const { explanation: e } = templateExplanation(facts);
    expect(e.summary).toContain(`${facts.unpaidDays ?? "?"} days`);
    expect(e.steps.join(" ")).toContain("365 days");
  });

  it("the over-cap check without the allocator explains the switch cost and break-even", () => {
    const check = checkAccount(onNode(20, { balance: { ...removed.balance } }), snapshot);
    const facts = buildDecisionFacts({ check, snapshotHash });
    expect(facts.verdict).toBe("move");
    const { explanation: e } = templateExplanation(facts);
    expect(e.steps.join(" ")).toContain(`forfeits about ${facts.switchCostHbar ?? "?"} HBAR`);
    expect(explanationProblems(e, facts)).toEqual([]);
  });

  it("names the wf-v1 rule for each no-move verdict", () => {
    const steps = (a: Account) => templateExplanation(decide(a).facts).explanation.steps.join(" ");
    expect(steps(onNode(5))).toContain("over 30 days the extra reward would not reach 5 times");
    expect(steps(onNode(1))).toContain("smaller than 2.00% of the full rate");
    expect(steps(onNode(6))).toContain("already pays the full rate");
  });
});

describe("explanationProblems", () => {
  const { facts } = decide(removed);
  const good: Explanation = {
    summary:
      "Account 0.0.10223690 stakes to node 27, which has left the network, so it earns 0.00% APR instead of 1.81% APR.",
    steps: [
      "About 53 HBAR a day and 19,487 HBAR a year are not being earned on 1074882 HBAR.",
      "The proposal moves the stake to node 49 (0.0.52) in the 2026-12-05 period under wf-v1.",
    ],
    numbersUsed: ["27", "0.00%", "1.81%", "53", "19,487", "1,074,882", "49"],
  };
  /** One-sentence explanation that lists exactly the numbers it writes. */
  const only = (summary: string, ...numbersUsed: string[]): Explanation => ({
    summary,
    steps: ["The decision comes from the allocator."],
    numbersUsed,
  });
  const problems = (e: unknown) => explanationProblems(e, facts);

  it("accepts text that uses only the facts (separators optional, trailing zeros ignored)", () => {
    expect(problems(good)).toEqual([]);
    expect(problems(only("Node 27 pays 0% against the full 1.81% APR.", "27", "0", "1.81"))).toEqual([]);
    expect(problems(only(`Snapshot ${snapshotHash} of 2026-12-05.`))).toEqual([]);
  });

  it("numbersUsed must match the numbers written", () => {
    expect(problems({ ...good, numbersUsed: good.numbersUsed.slice(1) })).toEqual([
      "numbersUsed: 27 is written but not listed",
    ]);
    expect(problems({ ...good, numbersUsed: [...good.numbersUsed, "30"] })).toEqual([
      "numbersUsed.7: 30 is listed but not written",
    ]);
    expect(problems(only("Node 27 is gone.", "27", "54"))).toEqual([
      "numbersUsed.1: 54 is not in the facts",
      "numbersUsed.1: 54 is listed but not written",
    ]);
    expect(problems(only("Node 27 is gone.", "27 HBAR"))).toEqual([
      'numbersUsed.0: "27 HBAR" is not a single number',
      "numbersUsed: 27 is written but not listed",
    ]);
    expect(problems(only("It earns 0.00% APR.", "0"))).toEqual([]);
  });

  it("rejects invented or re-rounded numbers", () => {
    expect(problems(only("It misses about 54 HBAR a day.", "54"))).toEqual([
      "summary: number 54 is not in the facts",
      "numbersUsed.0: 54 is not in the facts",
    ]);
    expect(problems(only("Node 49 pays about 1.8% APR.", "49", "1.8"))).toEqual([
      "summary: number 1.8 is not in the facts",
      "numbersUsed.1: 1.8 is not in the facts",
    ]);
    expect(problems(only("It misses 19.5k HBAR a year.", "19.5"))).toContain(
      'summary: number 19.5 has a suffix "k"',
    );
    expect(problems(only("That is twice the current rate."))).toEqual([
      'summary: spelled-out quantity "twice"',
    ]);
    expect(problems(only("Worth about $1,200 a year.", "1,200"))).toContain(
      "summary: currency other than HBAR",
    );
  });

  it("rejects advice and promise language", () => {
    for (const s of [
      "You should move to node 49.",
      "This move is guaranteed to pay 1.81%.",
      "Moving is risk-free.",
      "The account will earn 53 HBAR a day.",
      "We recommend node 49.",
    ]) {
      expect(
        problems(only(s, "49", "1.81", "53")).some((p) => p.includes("advice language")),
        s,
      ).toBe(true);
    }
  });

  it("rejects account, node and hash IDs not in the facts", () => {
    expect(problems(only("Unlike 0.0.800, it is staked to node 27.", "27"))).toEqual([
      "summary: account ID 0.0.800 is not in the facts",
    ]);
    // 30 is a fact (the horizon in days), but not a node in this decision.
    expect(problems(only("Node 30 would pay 1.81%.", "30", "1.81"))).toEqual([
      "summary: node 30 is not in the facts",
    ]);
    expect(problems(only("Moving to node 5 (0.0.8) is an option.", "5"))).toEqual([
      "summary: account ID 0.0.8 is not in the facts",
      "summary: node 5 is not in the facts", // 5 is a fact (the minimum-gain multiple), not this node
    ]);
    expect(problems(only(`Snapshot ${snapshotHash.slice(0, 20)}.`)).length).toBeGreaterThan(0);
    expect(problems(only("As of 2026-12-04."))).toContain("summary: date 2026-12-04 is not in the facts");
  });

  it("fails closed on schema problems and markup", () => {
    expect(problems({ ...good, extra: "x" }).length).toBeGreaterThan(0);
    expect(problems({ ...good, caveat: NOT_ADVICE }).length).toBeGreaterThan(0);
    expect(problems({ ...good, steps: [] }).length).toBeGreaterThan(0);
    expect(problems({ ...good, steps: ["a", "b", "c", "d", "e"] }).length).toBeGreaterThan(0);
    expect(problems({ ...good, steps: ["x".repeat(161)] }).length).toBeGreaterThan(0);
    expect(problems({ ...good, summary: "x".repeat(281) }).length).toBeGreaterThan(0);
    expect(problems({ summary: "Hi" })).not.toEqual([]);
    expect(problems(null)).not.toEqual([]);
    expect(problems(only("See <b>node 49</b>.", "49"))).toEqual(["summary: markup or link"]);
  });

  it("checks every step, not only the summary", () => {
    expect(
      problems({ ...good, steps: ["Gain: 60 HBAR a day."], numbersUsed: ["27", "0.00", "1.81", "60"] }),
    ).toEqual(["steps.0: number 60 is not in the facts", "numbersUsed.3: 60 is not in the facts"]);
    expect(
      problems({ ...good, steps: ["Returns are guaranteed."], numbersUsed: ["27", "0", "1.81"] }),
    ).toEqual(['steps.0: advice language "guarantee"']);
  });
});

describe("chooseExplanation", () => {
  const { facts } = decide(removed);

  it("uses a valid LLM candidate, given as an object or as JSON text, with the disclaimer added", () => {
    const candidate: Explanation = {
      summary: "Account 0.0.10223690 earns 0.00% APR on node 27, which is gone.",
      steps: ["A move to node 49 is proposed."],
      numbersUsed: ["0.00%", "27", "49"],
    };
    expect(chooseExplanation(candidate, facts)).toEqual({
      explanation: candidate,
      disclaimer: explanationDisclaimer(facts),
      source: "llm",
      problems: [],
    });
    expect(chooseExplanation(JSON.stringify(candidate), facts).source).toBe("llm");
  });

  it("falls back to the template on a bad candidate or non-JSON text", () => {
    const bad = chooseExplanation(
      { summary: "You should move now.", steps: ["Move."], numbersUsed: [] },
      facts,
    );
    expect(bad).toMatchObject({ ...templateExplanation(facts), source: "template" });
    expect(bad.problems).toEqual(['summary: advice language "You should"']);
    expect(chooseExplanation("Sure! Here is", facts)).toMatchObject({
      ...templateExplanation(facts),
      source: "template",
      problems: ["not JSON"],
    });
  });
});

describe("explanationPrompt", () => {
  it("passes the facts JSON as the only context and states the rules", () => {
    const { facts } = decide(removed);
    const { system, user } = explanationPrompt(facts);
    expect(user.startsWith("Decision facts:\n")).toBe(true);
    expect(JSON.parse(user.slice("Decision facts:\n".length))).toEqual(facts);
    for (const key of ['"summary"', '"steps"', '"numbersUsed"']) expect(system).toContain(key);
    expect(system).not.toContain("caveat");
    expect(system).toContain("exactly as written");
    // No engine number reaches the system message.
    expect(system).not.toContain("1,074,882");
    expect(system).not.toContain(snapshotHash);
  });
});

describe("checker pick wording", () => {
  it("labels a checker pick as the rule's pick, and a stored proposal as a proposed move", () => {
    const check = checkAccount(removed, snapshot);
    const proposal = allocateWfV1({ snapshot, snapshotHash, clients: [asClient(removed)] }).proposals[0];
    if (!proposal) throw new Error("expected a proposal for the removed-node account");
    const asPick = templateExplanation(
      buildDecisionFacts({ check, proposal, snapshotHash, checkerPick: true }),
    );
    const asProposal = templateExplanation(buildDecisionFacts({ check, proposal, snapshotHash }));
    expect(asPick.explanation.steps.join(" ")).toContain("The rule's pick: ");
    expect(asProposal.explanation.steps.join(" ")).toContain("Proposed move: ");
    expect(buildDecisionFacts({ check, snapshotHash, checkerPick: true }).checkerPick).toBeUndefined();
  });
});
