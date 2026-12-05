import { describe, expect, it } from "vitest";
import { DEFAULT_STAKING_CONFIG } from "./config.ts";
import { cmp, parseDec } from "./decimal.ts";
import { balanceRatio, impliedRewardedStakeHbar, networkRate, reserveFactor } from "./network-rate.ts";

// [case, T (tinybar), unreserved 0.0.800 (tinybar), expected R]
// Expected R from docs/verification/oracles/hip782_rate.py (Python decimal, independent implementation).
const ORACLE: [string, bigint, bigint, bigint][] = [
  [
    "mainnet 2026-12-04 period: T=8,962,540,421 HBAR, 0.0.800 above threshold",
    896254042100000000n,
    9791158348215106n,
    4967n,
  ],
  ["T at max_stake_rewarded, full reserve", 650000000000000000n, 8500000000000000n, 6849n],
  ["T below max_stake_rewarded, full reserve", 500000000000000000n, 17000000000000000n, 6849n],
  ["b = 0.5 (42.5M unreserved)", 500000000000000000n, 4250000000000000n, 5136n],
  ["75M unreserved, T=8,602,426,730 HBAR", 860242673000000000n, 7500000000000000n, 5103n],
  ["60M unreserved, T=8,962,540,421 HBAR + 12345678 tinybar", 896254042112345678n, 6000000000000000n, 4537n],
  ["1 tinybar unreserved", 896254042100000000n, 1n, 0n],
  ["empty reserve", 896254042100000000n, 0n, 0n],
  ["negative unreserved clamps to 0", 896254042100000000n, -5n, 0n],
  ["T under 1 HBAR pays nothing", 99999999n, 8500000000000000n, 0n],
  ["huge T: 50B HBAR", 5000000000000000000n, 8500000000000000n, 890n],
];

describe("networkRate", () => {
  it.each(ORACLE)("%s", (_name, T, unreserved, expected) => {
    expect(networkRate({ totalStakeRewardStart: T, unreservedBalance: unreserved })).toBe(expected);
  });

  it("reproduces mainnet's published 4967 for every tinybar remainder of T = 8,962,540,421 HBAR", () => {
    // max_total_reward / max_staking_reward_rate_per_hbar fixes T only to whole HBAR;
    // R must not depend on the unknown sub-HBAR part.
    for (const rem of [0n, 1n, 50_000_000n, 99_999_999n]) {
      expect(
        networkRate({
          totalStakeRewardStart: 896254042100000000n + rem,
          unreservedBalance: 9791158348215106n,
        }),
      ).toBe(4967n);
    }
  });

  it("never exceeds perHbarRewardRate", () => {
    expect(
      networkRate({ totalStakeRewardStart: 100_000_000n, unreservedBalance: 10n ** 18n }),
    ).toBeLessThanOrEqual(DEFAULT_STAKING_CONFIG.perHbarRewardRate);
  });

  it("falls as T grows past maxStakeRewarded (adding reward stake lowers R)", () => {
    const at = (hbar: bigint) =>
      networkRate({ totalStakeRewardStart: hbar * 100_000_000n, unreservedBalance: 10n ** 16n });
    expect(at(8_602_426_730n)).toBeGreaterThan(at(8_602_426_730n + 339_160_000n));
  });
});

describe("reserve factor b(2 − b)", () => {
  it("is 1 at or above the 85M threshold", () => {
    expect(cmp(reserveFactor(8_500_000_000_000_000n), parseDec("1"))).toBe(0);
    expect(cmp(reserveFactor(9_791_158_348_215_106n), parseDec("1"))).toBe(0);
  });

  it("is 0.75 at half the threshold (build plan Section 7.7)", () => {
    expect(cmp(reserveFactor(4_250_000_000_000_000n), parseDec("0.75"))).toBe(0);
  });

  it("truncates b to 8 significant digits", () => {
    expect(cmp(balanceRatio(7_500_000_000_000_000n), parseDec("0.88235294"))).toBe(0);
  });
});

describe("impliedRewardedStakeHbar", () => {
  it("recovers T = 8,962,540,421 HBAR from mainnet's 2026-12-05 /network/stake", () => {
    expect(impliedRewardedStakeHbar(44516938271107n, 4967n)).toBe(8_962_540_421n);
  });

  it("refuses inconsistent inputs", () => {
    expect(() => impliedRewardedStakeHbar(44516938271108n, 4967n)).toThrow();
    expect(impliedRewardedStakeHbar(0n, 0n)).toBeUndefined();
  });
});
