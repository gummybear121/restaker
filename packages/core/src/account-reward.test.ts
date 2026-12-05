import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { accountReward, clampedStakePeriodStart, NOT_SET, rewardedPeriods } from "./account-reward.ts";
import { parseMirrorJson } from "./mirror/json.ts";

const HBAR = 100_000_000n;

// Real payouts to 0.0.10928850 (staked to 0.0.23 = node_id 20), fetched during period 20792.
const payouts = (
  parseMirrorJson(
    readFileSync(
      join(import.meta.dirname, "..", "test", "fixtures", "mainnet", "pd-20792", "rewards-0.0.10928850.json"),
      "utf8",
    ),
  ) as { rewards: { amount: bigint; timestamp: string }[] }
).rewards;

describe("rewardedPeriods", () => {
  it("pays start+1 … current−1: a switch on day D is never paid", () => {
    // switched (stakePeriodStart = D) on 2026-12-05 = 20792
    expect(rewardedPeriods(20792, 20792, 365)).toBeUndefined();
    expect(rewardedPeriods(20792, 20793, 365)).toBeUndefined(); // D+1 is not over yet
    expect(rewardedPeriods(20792, 20794, 365)).toEqual({ first: 20793, last: 20793 }); // paid from D+2
  });

  it("after a payout (start = current−1) the next day pays exactly one period", () => {
    expect(rewardedPeriods(20790, 20792, 365)).toEqual({ first: 20791, last: 20791 });
  });

  it("never pays more than 365 periods (365-day forfeit)", () => {
    const span = rewardedPeriods(20000, 20792, 365);
    expect(span).toEqual({ first: 20427, last: 20791 });
    expect((span?.last ?? 0) - (span?.first ?? 0) + 1).toBe(365);
    expect(clampedStakePeriodStart(20000, 20792, 365)).toBe(20426);
  });

  it("is empty when the account never staked to a node", () => {
    expect(rewardedPeriods(NOT_SET, 20792, 365)).toBeUndefined();
  });
});

describe("accountReward on real 0.0.10928850 payouts", () => {
  it("today's payout is one period at 0.0.23's published 2401 on a whole-HBAR stake", () => {
    const today = payouts[0];
    expect(today?.timestamp.startsWith("1796468")).toBe(true); // 2026-12-05 ~11:02 UTC
    expect((today?.amount ?? 0n) % 2401n).toBe(0n);
    const stakeHbar = (today?.amount ?? 0n) / 2401n; // 790,652,305 HBAR at the start of 2026-12-04
    expect(stakeHbar).toBe(790_652_305n);

    const reward = accountReward({
      currentPeriod: 20792,
      stakePeriodStart: 20790, // rewarded on 2026-12-04 ⇒ start = that day − 1
      totalStake: 793_822_569n * HBAR, // balance now differs: the first-period stake wins
      stakeAtStartOfLastRewardedPeriod: stakeHbar * HBAR + 12_345n,
      rateFor: (p) => (p === 20791 ? 2401n : 0n),
    });
    expect(reward).toBe(today?.amount);
  });

  it("yesterday's payout factors exactly as rate 2400 × 790,012,322 HBAR", () => {
    expect(payouts[1]?.amount).toBe(2400n * 790_012_322n);
  });
});

describe("accountReward rules", () => {
  const base = {
    currentPeriod: 20800,
    stakePeriodStart: 20795,
    totalStake: 100_000n * HBAR + 99_999_999n,
    rateFor: () => 4967n,
  };

  it("sums rate × whole HBAR over every unpaid period", () => {
    expect(accountReward(base)).toBe(4n * 100_000n * 4967n);
  });

  it("pays nothing on a removed node or when rewards are declined", () => {
    expect(accountReward({ ...base, nodeDeleted: true })).toBe(0n);
    expect(accountReward({ ...base, declineReward: true })).toBe(0n);
  });
});
