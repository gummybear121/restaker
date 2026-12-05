import { describe, expect, it } from "vitest";
import { DEFAULT_STAKING_CONFIG } from "./config.ts";
import { nodeRate, nodeRoom } from "./node-rate.ts";

const HBAR = 100_000_000n;
const CAP = 450_000_000n * HBAR;
const R = 4967n;

describe("nodeRate", () => {
  it("pays the full R up to and including the cap", () => {
    expect(nodeRate({ networkRate: R, stakeRewardStart: 100_000_000n * HBAR, maxStake: CAP })).toBe(R);
    expect(nodeRate({ networkRate: R, stakeRewardStart: CAP, maxStake: CAP })).toBe(R);
  });

  it("dilutes an over-cap node to floor(R × cap / S): 0.0.23 at about 930.66M pays 2401", () => {
    // Build plan Section 2.1: 4967 × 450 / 930.66 = 2401, the rate mainnet published for 0.0.23.
    expect(nodeRate({ networkRate: R, stakeRewardStart: 930_660_000n * HBAR, maxStake: CAP })).toBe(2401n);
  });

  it("drops below R as soon as S passes the cap by one tinybar", () => {
    expect(nodeRate({ networkRate: R, stakeRewardStart: CAP + 1n, maxStake: CAP })).toBe(R - 1n);
  });

  it("pays nothing on a removed node", () => {
    expect(
      nodeRate({ networkRate: R, stakeRewardStart: 100_000_000n * HBAR, maxStake: CAP, deleted: true }),
    ).toBe(0n);
  });

  it("pays nothing when the node had no rewarded stake at period start", () => {
    expect(nodeRate({ networkRate: R, stakeRewardStart: 0n, maxStake: CAP })).toBe(0n);
  });

  it("never exceeds perHbarRewardRate", () => {
    expect(nodeRate({ networkRate: 9000n, stakeRewardStart: HBAR, maxStake: CAP })).toBe(
      DEFAULT_STAKING_CONFIG.perHbarRewardRate,
    );
  });

  it("is monotone non-increasing in S (property check over a sweep)", () => {
    let prev = R;
    for (let s = 400_000_000n; s <= 2_000_000_000n; s += 7_919_191n) {
      const r = nodeRate({ networkRate: R, stakeRewardStart: s * HBAR, maxStake: CAP });
      expect(r).toBeLessThanOrEqual(prev);
      prev = r;
    }
  });

  it("uses min(stakeRewardStart, stake) when requireMinStakeToReward is on", () => {
    const cfg = { ...DEFAULT_STAKING_CONFIG, requireMinStakeToReward: true };
    expect(nodeRate({ networkRate: R, stakeRewardStart: HBAR, maxStake: CAP, stake: 0n }, cfg)).toBe(0n);
  });
});

describe("nodeRoom", () => {
  it("leaves β of the cap free", () => {
    // β = 10%: usable 405M; a node at 400M has 5M of room
    expect(nodeRoom(400_000_000n * HBAR, CAP, 1_000n)).toBe(5_000_000n * HBAR);
  });

  it("is 0 for a full or over-cap node", () => {
    expect(nodeRoom(930_660_000n * HBAR, CAP, 1_000n)).toBe(0n);
  });

  it("rejects a buffer outside 0–100%", () => {
    expect(() => nodeRoom(0n, CAP, 10_001n)).toThrow(RangeError);
  });
});
