import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { DEFAULT_STAKING_CONFIG } from "./config.ts";
import { cmp, formatDec, ONE } from "./decimal.ts";
import { parseMirrorJson } from "./mirror/json.ts";
import { NetworkStakeSchema } from "./mirror/schemas.ts";
import { impliedRewardedStakeHbar, networkRate } from "./network-rate.ts";
import {
  PLAN_BASE_DRAIN_PER_DAY,
  PLAN_STRESS_DRAIN_PER_DAY,
  projectRates,
  projectThresholdDate,
  reserveState,
  scenarioDrain,
  thresholdCrossing,
  trailingDrainPerDay,
  type ReservePoint,
} from "./reserve.ts";
import { mirrorTimestampSeconds, periodOf, TINYBARS_PER_HBAR } from "./units.ts";

const HBAR = TINYBARS_PER_HBAR;
const M = 1_000_000n * HBAR;
const THRESHOLD = DEFAULT_STAKING_CONFIG.rewardBalanceThreshold;

const stake = NetworkStakeSchema.parse(
  parseMirrorJson(
    readFileSync(join(import.meta.dirname, "../test/fixtures/mainnet/pd-20792/network-stake.json"), "utf8"),
  ),
);
const P20792: ReservePoint = {
  period: periodOf(mirrorTimestampSeconds(stake.staking_period.from)),
  unreserved: stake.unreserved_staking_reward_balance,
  maxTotalReward: stake.max_total_reward,
};
/** Period 20793's /network/stake values (local archive pd-20793 network-stake.json, sha256 f237b417...). */
const P20793: ReservePoint = {
  period: 20793,
  unreserved: 9_751_336_277_326_320n,
  maxTotalReward: 44_518_118_978_709n,
};

describe("reserveState", () => {
  it("is b = 1 and factor 1 on the real 2026-12-05 reserve (97.91M HBAR)", () => {
    const s = reserveState(P20792.unreserved);
    expect(P20792.period).toBe(20792);
    expect(s.belowThreshold).toBe(false);
    expect(cmp(s.b, ONE)).toBe(0);
    expect(cmp(s.factor, ONE)).toBe(0);
    expect(s.headroom).toBe(1_291_158_348_215_106n);
  });

  it("matches the Section 7.7 table (b and b(2−b) at 75M, 60M, 42.5M)", () => {
    expect(formatDec(reserveState(75n * M).b)).toBe("0.88235294");
    expect(formatDec(reserveState(75n * M).factor).slice(0, 5)).toBe("0.986");
    expect(formatDec(reserveState(60n * M).factor).slice(0, 5)).toBe("0.913");
    expect(formatDec(reserveState((85n * M) / 2n).factor)).toBe("0.75");
    expect(reserveState(THRESHOLD).belowThreshold).toBe(false);
    expect(reserveState(THRESHOLD - 1n).belowThreshold).toBe(true);
  });
});

describe("trailingDrainPerDay", () => {
  it("is the real one-day fall of the unreserved balance from 20792 to 20793", () => {
    // 97,911,583.48215106 − 97,513,362.77326320 = 398,220.70888786 HBAR
    expect(trailingDrainPerDay([P20793, P20792])).toBe(39_822_070_888_786n);
  });

  it("is null with one reading and averages over gaps inside the window only", () => {
    expect(trailingDrainPerDay([P20792])).toBeNull();
    expect(trailingDrainPerDay([])).toBeNull();
    const pts = [
      { period: 100, unreserved: 1_000n * M }, // outside a 7-day window ending at 110
      { period: 104, unreserved: 100n * M },
      { period: 107, unreserved: 97n * M }, // 106 missing
      { period: 110, unreserved: 94n * M },
    ];
    expect(trailingDrainPerDay(pts, 7)).toBe(1n * M);
    expect(trailingDrainPerDay(pts, 10)).toBe(((1_000n - 94n) * M) / 10n);
    expect(
      trailingDrainPerDay([
        { period: 1, unreserved: 90n * M },
        { period: 2, unreserved: 91n * M },
      ]),
    ).toBe(-1n * M);
  });

  it("refuses two readings for one period and a bad window", () => {
    expect(() => trailingDrainPerDay([P20792, P20792])).toThrow(/two readings/);
    expect(() => trailingDrainPerDay([P20792], 0)).toThrow(RangeError);
  });
});

describe("Section 2.5 scenarios", () => {
  it("reproduces the plan's dates from the plan's own figures (base 2027-01-23, stress 2027-01-03)", () => {
    const base = thresholdCrossing(20792, P20792.unreserved, PLAN_BASE_DRAIN_PER_DAY);
    expect(base).toEqual({ status: "crossing", crossingPeriod: 20841, firstReducedPeriod: 20842 });
    const stress = thresholdCrossing(20792, P20792.unreserved, PLAN_STRESS_DRAIN_PER_DAY);
    expect(stress.crossingPeriod).toBe(20821);
    // live max_total_reward (445,169.38 HBAR) lands on the same day
    expect(thresholdCrossing(20792, P20792.unreserved, stake.max_total_reward).crossingPeriod).toBe(20821);
  });

  it("falls back to the plan figures with a single reading", () => {
    const base = projectThresholdDate([P20792], "base");
    expect(base).toMatchObject({ source: "plan", crossingDate: "2027-01-23", daysToThreshold: 49 });
    const stress = projectThresholdDate([{ period: P20792.period, unreserved: P20792.unreserved }], "stress");
    expect(stress).toMatchObject({ source: "plan", crossingDate: "2027-01-03", daysToThreshold: 29 });
    expect(projectThresholdDate([P20792], "stress")).toMatchObject({
      source: "max-payout",
      crossingDate: "2027-01-03",
    });
  });

  it("uses the measured drain once two readings exist (real 20792 → 20793)", () => {
    const base = projectThresholdDate([P20792, P20793], "base", { today: 20793 });
    // (97,513,362.77 − 85M) / 398,220.71 = 31.4 days → during 2027-01-06
    expect(base).toMatchObject({
      source: "measured",
      drainPerDay: 39_822_070_888_786n,
      fromPeriod: 20793,
      status: "crossing",
      crossingPeriod: 20824,
      crossingDate: "2027-01-06",
      daysToThreshold: 31,
    });
    const stress = projectThresholdDate([P20792, P20793], "stress", { today: 20793 });
    expect(stress).toMatchObject({
      source: "max-payout",
      drainPerDay: 44_518_118_978_709n,
      crossingDate: "2027-01-03",
    });
  });

  it("stress takes the base drain when the measured drain exceeds the max payout", () => {
    const pts = [
      { period: 10, unreserved: 100n * M, maxTotalReward: 400_000n * HBAR },
      { period: 11, unreserved: 99n * M, maxTotalReward: 400_000n * HBAR },
    ];
    expect(scenarioDrain(pts, "stress")).toEqual({
      scenario: "stress",
      drainPerDay: 1n * M,
      source: "measured",
    });
  });

  it("reports below and never", () => {
    expect(thresholdCrossing(1, THRESHOLD - 1n, 1n * M).status).toBe("below");
    expect(thresholdCrossing(1, 90n * M, 0n).status).toBe("never");
    expect(thresholdCrossing(1, 90n * M, -5n).status).toBe("never");
    expect(thresholdCrossing(1, 90n * M, 1n).status).toBe("never"); // ~1.4e15 days
    expect(thresholdCrossing(1, THRESHOLD, 1n)).toEqual({
      status: "crossing",
      crossingPeriod: 1,
      firstReducedPeriod: 2,
    });
    expect(() => projectThresholdDate([], "base")).toThrow(/no 0.0.800 readings/);
  });
});

describe("projectRates", () => {
  const T =
    (impliedRewardedStakeHbar(stake.max_total_reward, stake.max_staking_reward_rate_per_hbar) ?? 0n) * HBAR;

  it("starts at the published 4967 and falls only after the crossing", () => {
    const path = projectRates(P20792, PLAN_STRESS_DRAIN_PER_DAY, T, 60);
    expect(path[0]?.rate).toBe(4967n);
    const crossing = 20821;
    for (const p of path) {
      if (p.period <= crossing) expect(p.rate).toBe(4967n);
      else expect(cmp(p.b, ONE)).toBe(-1);
    }
    // b(2−b) falls gently: still 4967 just after the crossing, about 2.6% lower 30 days on (71.2M HBAR)
    expect(path[crossing - 20792 + 1]?.rate).toBe(4967n);
    expect(path).toHaveLength(61);
    expect(path[60]?.rate).toBe(4836n);
  });

  it("floors the balance at 0, where R is 0", () => {
    const path = projectRates({ period: 0, unreserved: 10n * M }, 6n * M, T, 3);
    expect(path.map((p) => p.unreserved)).toEqual([10n * M, 4n * M, 0n, 0n]);
    expect(path.at(-1)?.rate).toBe(0n);
  });
});

/** xorshift64*, as in properties.test.ts. */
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
const RUNS = 1_000;
const SEED = 20_793;

describe(`reserve properties (seed ${SEED}, ${RUNS} runs)`, () => {
  it("the crossing day is the last day starting at or above 85M under constant drain", () => {
    const r = rng(SEED);
    for (let i = 0; i < RUNS; i++) {
      const u = THRESHOLD + r(50n * M);
      const d = 1n + r(2n * M);
      const c = thresholdCrossing(0, u, d);
      const k = BigInt(c.crossingPeriod ?? -1);
      expect(c.status, `u=${u} d=${d}`).toBe("crossing");
      expect(u - k * d >= THRESHOLD && u - (k + 1n) * d < THRESHOLD, `u=${u} d=${d}`).toBe(true);
    }
  });

  it("a larger drain never moves the crossing later; stress is never later than base", () => {
    const r = rng(SEED + 1);
    for (let i = 0; i < RUNS; i++) {
      const u = THRESHOLD + r(50n * M);
      const d1 = 1n + r(1n * M);
      const d2 = d1 + r(1n * M);
      const a = thresholdCrossing(0, u, d1).crossingPeriod ?? Infinity;
      const b = thresholdCrossing(0, u, d2).crossingPeriod ?? Infinity;
      expect(b <= a, `u=${u} d1=${d1} d2=${d2}`).toBe(true);
      const pts: ReservePoint[] = [
        { period: 5, unreserved: u + r(5n * M) },
        { period: 6, unreserved: u, maxTotalReward: r(1n * M) },
      ];
      const base = projectThresholdDate(pts, "base");
      const stress = projectThresholdDate(pts, "stress");
      expect(stress.drainPerDay >= base.drainPerDay).toBe(true);
      expect((stress.crossingPeriod ?? Infinity) <= (base.crossingPeriod ?? Infinity)).toBe(true);
    }
  });

  it("projected R is non-increasing over time and equals networkRate on each day", () => {
    const r = rng(SEED + 2);
    for (let i = 0; i < 100; i++) {
      const T = 1n * HBAR + r(20_000_000_000n * HBAR);
      const path = projectRates({ period: 0, unreserved: r(120n * M) }, r(2n * M), T, 40);
      for (let j = 1; j < path.length; j++) {
        const p = path[j];
        const prev = path[j - 1];
        if (!p || !prev) throw new Error("unreachable");
        expect(p.rate <= prev.rate, `T=${T} j=${j}`).toBe(true);
        expect(p.rate).toBe(networkRate({ totalStakeRewardStart: T, unreservedBalance: p.unreserved }));
      }
    }
  });
});
