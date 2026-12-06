import { describe, expect, it } from "vitest";
import { engineReward, judgeV8, predictV8, type RateLookup } from "./predict.ts";

// Z holds 100 HBAR (plus a little from rewards and triggers: whole HBAR stays 100). Node A = 0, B = 3.
// Move on D = 20800. Testnet-like rates: A pays 458 on day D, B pays 455 on D and D+1, 456 on D+2.
const D = 20800;
const stake = 100_00000000n + 12_345n;
const table: Record<string, bigint> = {
  [`0:${D}`]: 458n,
  [`3:${D}`]: 455n,
  [`3:${D + 1}`]: 455n,
  [`3:${D + 2}`]: 456n,
};
const rate: RateLookup = (n, p) => table[`${n}:${p}`];
const onTime = [D + 1, D + 2, D + 3].map((period) => ({ period, totalStake: stake }));

describe("predictV8", () => {
  const p = predictV8({ nodeA: 0, nodeB: 3, movePeriod: D, triggers: onTime, rate });

  it("code reading: D+1 pays nothing, D+2 pays D+1 on B, D+3 pays D+2 on B", () => {
    expect(p.code).toEqual({ perTrigger: [0n, 45_500n, 45_600n], total: 91_100n, missing: [] });
  });

  it("old node pays day D: 100 × 458 more, on the first trigger", () => {
    expect(p.oldNodePaysSwitchDay).toEqual({
      perTrigger: [45_800n, 45_500n, 45_600n],
      total: 136_900n,
      missing: [],
    });
  });

  it("diagnostic: new node pays day D: 100 × 455 more", () => {
    expect(p.newNodePaysSwitchDay.total).toBe(136_600n);
  });

  it("a late first trigger (D+2) pays D+1 at once; the switch day is still the only difference", () => {
    const late = predictV8({
      nodeA: 0,
      nodeB: 3,
      movePeriod: D,
      triggers: [
        { period: D + 2, totalStake: stake },
        { period: D + 3, totalStake: stake },
      ],
      rate,
    });
    expect(late.code.perTrigger).toEqual([45_500n, 45_600n]);
    expect(late.oldNodePaysSwitchDay.perTrigger).toEqual([91_300n, 45_600n]);
  });

  it("names the rates it lacks instead of guessing", () => {
    const sparse: RateLookup = (n, p) => (n === 3 && p === D + 1 ? 455n : undefined);
    const q = predictV8({ nodeA: 0, nodeB: 3, movePeriod: D, triggers: onTime, rate: sparse });
    expect(q.code.missing).toEqual([`3:${D + 2}`]);
    expect(q.oldNodePaysSwitchDay.missing).toEqual([`3:${D + 2}`, `0:${D}`]);
  });

  it("refuses triggers that are not after D and increasing", () => {
    expect(() =>
      predictV8({ nodeA: 0, nodeB: 3, movePeriod: D, triggers: [{ period: D, totalStake: stake }], rate }),
    ).toThrow();
    expect(() =>
      predictV8({ nodeA: 0, nodeB: 3, movePeriod: D, triggers: [...onTime].reverse(), rate }),
    ).toThrow();
    expect(() => predictV8({ nodeA: 0, nodeB: 3, movePeriod: D, triggers: [], rate })).toThrow();
  });
});

describe("judgeV8", () => {
  const p = predictV8({ nodeA: 0, nodeB: 3, movePeriod: D, triggers: onTime, rate });

  it("observed 0 + 45,500 + 45,600 is the code reading: PASS", () => {
    expect(judgeV8([0n, 45_500n, 45_600n], p)).toMatchObject({
      verdict: "code-reading",
      passed: true,
      observedTotal: 91_100n,
      perTriggerMatches: { code: true, oldNodePaysSwitchDay: false, newNodePaysSwitchDay: false },
    });
  });

  it("observed 45,800 + 45,500 + 45,600 means the old node paid day D: FAIL, forfeitDays → 0", () => {
    expect(judgeV8([45_800n, 45_500n, 45_600n], p)).toMatchObject({
      verdict: "old-node-pays-switch-day",
      passed: false,
    });
  });

  it("a total equal to the old-node reading counts even if the payout came a day later", () => {
    expect(judgeV8([0n, 91_300n, 45_600n], p)).toMatchObject({
      verdict: "old-node-pays-switch-day",
      perTriggerMatches: { oldNodePaysSwitchDay: false },
    });
  });

  it("names the new-node result and anything else", () => {
    expect(judgeV8([45_500n, 45_500n, 45_600n], p).verdict).toBe("new-node-pays-switch-day");
    expect(judgeV8([1n, 45_500n, 45_600n], p)).toMatchObject({ verdict: "neither", passed: false });
  });

  it("cannot decide when node A paid 0 on day D, or when rates are missing", () => {
    const zeroA: RateLookup = (n, pp) => (n === 0 ? 0n : rate(n, pp));
    const z = predictV8({ nodeA: 0, nodeB: 3, movePeriod: D, triggers: onTime, rate: zeroA });
    expect(judgeV8([0n, 45_500n, 45_600n], z)).toMatchObject({
      verdict: "indistinguishable",
      passed: undefined,
    });
    const m = predictV8({ nodeA: 0, nodeB: 3, movePeriod: D, triggers: onTime, rate: () => undefined });
    expect(judgeV8([0n, 0n, 0n], m)).toMatchObject({
      verdict: "inconclusive-missing-rates",
      passed: undefined,
    });
  });
});

describe("engineReward", () => {
  it("pays start+1 … current−1 at whole HBAR (the move's own payout)", () => {
    // Staked on s = D − 2, moved on D: pays D − 1 only, at A's rate.
    const r = engineReward(
      { currentPeriod: D, stakePeriodStart: D - 2, totalStake: stake, nodeId: 0 },
      (_n, p) => (p === D - 1 ? 458n : undefined),
    );
    expect(r).toEqual({ amount: 45_800n, missing: [] });
  });
});
