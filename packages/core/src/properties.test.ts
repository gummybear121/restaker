import { describe, expect, it } from "vitest";
import { accountReward } from "./account-reward.ts";
import { DEFAULT_STAKING_CONFIG } from "./config.ts";
import { assessFee, DEFAULT_FEE_TERMS } from "./fee.ts";
import { moveEconomics, WF_V1_PARAMS } from "./move-economics.ts";
import { networkRate } from "./network-rate.ts";
import { nodeRate, nodeRoom } from "./node-rate.ts";

/**
 * Property tests (build plan Phase 1 test plan) over seeded random inputs, so any failure is
 * reproducible from the printed seed. Plain loops instead of a property-testing dependency.
 */
const RUNS = 2_000;
const SEED = 20_792;

/** xorshift64*: deterministic bigint generator. */
function rng(seed: number): (max: bigint) => bigint {
  let s = BigInt(seed) | 1n;
  const MASK = (1n << 64n) - 1n;
  return (max: bigint) => {
    s ^= s >> 12n;
    s ^= (s << 25n) & MASK;
    s ^= s >> 27n;
    const r = (s * 2685821657736338717n) & MASK;
    return max <= 0n ? 0n : r % (max + 1n);
  };
}

const HBAR = 100_000_000n;
const MAX_STAKE = DEFAULT_STAKING_CONFIG.maxStake; // 450M HBAR
const R_MAX = DEFAULT_STAKING_CONFIG.perHbarRewardRate; // 6849

describe(`properties (seed ${SEED}, ${RUNS} runs each)`, () => {
  it("nodeRate never exceeds R, is never negative, and is 0 for a deleted node", () => {
    const r = rng(SEED);
    for (let i = 0; i < RUNS; i++) {
      const R = r(R_MAX);
      const S = r(3n * MAX_STAKE);
      const rate = nodeRate({ networkRate: R, stakeRewardStart: S, maxStake: MAX_STAKE });
      expect(rate >= 0n && rate <= R, `R=${R} S=${S}`).toBe(true);
      expect(nodeRate({ networkRate: R, stakeRewardStart: S, maxStake: MAX_STAKE, deleted: true })).toBe(0n);
    }
  });

  it("nodeRate is non-increasing in the node's stake and equals R at or under the cap", () => {
    const r = rng(SEED + 1);
    for (let i = 0; i < RUNS; i++) {
      const R = r(R_MAX);
      const a = r(3n * MAX_STAKE);
      const b = a + r(MAX_STAKE);
      const ra = nodeRate({ networkRate: R, stakeRewardStart: a, maxStake: MAX_STAKE });
      const rb = nodeRate({ networkRate: R, stakeRewardStart: b, maxStake: MAX_STAKE });
      expect(rb <= ra, `R=${R} a=${a} b=${b}`).toBe(true);
      if (a <= MAX_STAKE) expect(ra).toBe(R);
    }
  });

  it("networkRate stays within [0, 6849], falls as T grows and rises with the reserve", () => {
    const r = rng(SEED + 2);
    const threshold = DEFAULT_STAKING_CONFIG.rewardBalanceThreshold;
    for (let i = 0; i < RUNS; i++) {
      const T = r(20_000_000_000n * HBAR);
      const T2 = T + r(1_000_000_000n * HBAR);
      const u = r(2n * threshold);
      const u2 = u + r(threshold);
      const base = networkRate({ totalStakeRewardStart: T, unreservedBalance: u });
      expect(base >= 0n && base <= R_MAX, `T=${T} u=${u}`).toBe(true);
      expect(networkRate({ totalStakeRewardStart: T2, unreservedBalance: u }) <= base || T < HBAR).toBe(true);
      expect(networkRate({ totalStakeRewardStart: T, unreservedBalance: u2 }) >= base).toBe(true);
    }
  });

  it("nodeRoom never exceeds the buffered cap and is 0 for a full node", () => {
    const r = rng(SEED + 3);
    for (let i = 0; i < RUNS; i++) {
      const S = r(2n * MAX_STAKE);
      const bps = r(10_000n);
      const room = nodeRoom(S, MAX_STAKE, bps);
      const buffered = (MAX_STAKE * (10_000n - bps)) / 10_000n;
      expect(room >= 0n, `S=${S} bps=${bps}`).toBe(true);
      // Filling the room never takes a node past its buffered cap
      if (room > 0n) expect(S + room).toBe(buffered);
      if (S >= buffered) expect(room).toBe(0n);
    }
  });

  it("accountReward is non-negative, uses whole HBAR, and never pays more than 365 periods at R", () => {
    const r = rng(SEED + 4);
    for (let i = 0; i < RUNS; i++) {
      const current = 20_000 + Number(r(1_000n));
      const start = current - 1 - Number(r(800n));
      const stake = r(1_000_000_000n * HBAR);
      const R = r(R_MAX);
      const reward = accountReward({
        currentPeriod: current,
        stakePeriodStart: start,
        totalStake: stake,
        rateFor: () => R,
      });
      expect(reward >= 0n).toBe(true);
      expect(reward <= 365n * R * (stake / HBAR)).toBe(true);
      expect(R === 0n || reward % R === 0n).toBe(true);
    }
  });

  it("the fee is between 0 and 15% of the extra reward, and 0 when the basis is not positive", () => {
    const r = rng(SEED + 5);
    for (let i = 0; i < RUNS; i++) {
      const days = 1 + Number(r(40n));
      const periods = Array.from({ length: days }, (_, d) => ({
        period: 20_793 + d,
        stakeHbar: r(10_000_000n),
        rateNew: r(R_MAX),
        rateOld: r(R_MAX),
      }));
      const a = assessFee(periods, { ...DEFAULT_FEE_TERMS, firstPeriod: 20_793 }, r(1_000_000n * HBAR));
      expect(a.fee >= 0n && a.basis >= 0n).toBe(true);
      expect(a.fee * 10_000n <= a.basis * 1_500n).toBe(true);
      if (a.basis === 0n) expect(a.fee).toBe(0n);
    }
  });

  it("move economics: the forfeit is one day at the old rate and break-even is finite only with a gain", () => {
    const r = rng(SEED + 6);
    for (let i = 0; i < RUNS; i++) {
      const stake = r(1_000_000_000n * HBAR);
      const oldRate = r(R_MAX);
      const newRate = r(R_MAX);
      const e = moveEconomics(stake, oldRate, newRate, WF_V1_PARAMS);
      expect(e.forfeit).toBe((stake / HBAR) * oldRate);
      if (e.dailyGain <= 0n) expect(e.breakevenDays).toBeUndefined();
    }
  });
});
