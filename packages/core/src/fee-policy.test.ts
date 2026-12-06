import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { loadSnapshotFixture } from "../test/fixtures.ts";
import { parseDec } from "./decimal.ts";
import { assessFee, DEFAULT_FEE_TERMS, type FeePeriod } from "./fee.ts";
import {
  allowanceFor,
  decideTier,
  DEFAULT_PROJECTION_TERMS,
  paidTierThresholdHbar,
  parseUsdPerHbar,
  projectFee,
  pullLimit,
  tinybarToUsd,
  usdToTinybarCeil,
} from "./fee-policy.ts";
import { parseMirrorJson } from "./mirror/json.ts";
import { AccountSchema } from "./mirror/schemas.ts";
import { nodeRate } from "./node-rate.ts";
import { findNode, buildSnapshot } from "./snapshot.ts";
import { SECONDS_PER_DAY } from "./units.ts";

const HBAR = 100_000_000n;
const PRICE = parseUsdPerHbar("0.0446"); // plan's network exchange rate of 2026-12-05

// Real mainnet period 20792 (2026-12-05): R = 4967, 0.0.23 (node 20) published 2401, 0.0.8 (node 5) published 4417.
const raw = loadSnapshotFixture(20792);
const snapshot = buildSnapshot(raw.stake, raw.nodePages);
const R = snapshot.previousRate;
const node = (id: number) => {
  const n = findNode(snapshot, id);
  if (!n) throw new Error(`node ${id} missing from fixture`);
  return n;
};
const RATE_23 = node(20).rewardRateStart;
const RATE_8_PUBLISHED = node(5).rewardRateStart;
/** 0.0.8's rate for period 20792 projected from its stake_rewarded at the start of the period (the allocator's view). */
const RATE_8_PROJECTED = nodeRate({
  networkRate: R,
  stakeRewardStart: node(5).stakeRewarded,
  maxStake: node(5).maxStake,
});
const NO_FORFEIT = {
  ...DEFAULT_PROJECTION_TERMS,
  params: { ...DEFAULT_PROJECTION_TERMS.params, forfeitDays: 0n },
};

const DIR = join(import.meta.dirname, "..", "test", "fixtures", "mainnet", "pd-20792");
const account = (id: string) =>
  AccountSchema.parse(parseMirrorJson(readFileSync(join(DIR, `account-${id}.json`), "utf8")));

/** |a − b| ≤ b × bps / 10,000 */
const within = (a: bigint, b: bigint, bps: bigint) => (a > b ? a - b : b - a) * 10_000n <= b * bps;

describe("fixture rates", () => {
  it("are the plan's figures", () => {
    expect([R, RATE_23, RATE_8_PUBLISHED, RATE_8_PROJECTED]).toEqual([4967n, 2401n, 4417n, 4412n]);
  });
});

describe("projectFee", () => {
  it("1M HBAR off a removed node: 12-month fee 2,719.43 HBAR (Section 7.4: 2,719 HBAR, $121)", () => {
    const p = projectFee(1_000_000n * HBAR, 0n, R);
    expect(p.extra).toBe(1_000_000n * 4967n * 365n); // 18,129.55 HBAR
    expect(p.forfeitNet).toBe(0n);
    expect(p.fee).toBe(271_943_250_000n);
  });

  it("1M HBAR off 0.0.23: extra 9,365.9 HBAR less the forfeited 24.01 HBAR day (Section 7.4: 9,366 / 1,405)", () => {
    const p = projectFee(1_000_000n * HBAR, RATE_23, R);
    expect(p.dailyGain).toBe(1_000_000n * 2566n);
    expect(p.extra).toBe(936_590_000_000n);
    expect(p.forfeitNet).toBe(2_401_000_000n);
    expect(p.basis).toBe(934_189_000_000n);
    expect(p.fee).toBe(140_128_350_000n); // 1,401.28 HBAR; the plan's 1,405 omits the forfeit
  });

  it("counts whole HBAR only and rounds the fee down", () => {
    const p = projectFee(1_000n * HBAR + 99_999_999n, 0n, 3n, {
      ...DEFAULT_PROJECTION_TERMS,
      horizonDays: 1,
    });
    expect(p.stakeHbar).toBe(1_000n);
    expect(p.fee).toBe((3_000n * 1500n) / 10_000n); // 450 exactly
    expect(projectFee(7n * HBAR, 0n, 1n, { ...DEFAULT_PROJECTION_TERMS, horizonDays: 1 }).fee).toBe(1n); // 1.05 → 1
  });

  it("is 0 for no gain, or when the forfeit outweighs the gain", () => {
    expect(projectFee(1_000_000n * HBAR, R, R).fee).toBe(0n);
    expect(projectFee(1_000_000n * HBAR, 4967n, 4000n).fee).toBe(0n);
    const tiny = projectFee(1_000_000n * HBAR, 4960n, 4967n, {
      ...DEFAULT_PROJECTION_TERMS,
      horizonDays: 30,
    });
    expect(tiny.extra).toBeLessThan(tiny.forfeitNet);
    expect(tiny.basis).toBe(0n);
  });

  it("over 30 days equals assessFee over 30 identical periods with the same forfeit (first assessment)", () => {
    const terms30 = { ...DEFAULT_PROJECTION_TERMS, horizonDays: 30 };
    for (const [stake, rateOld] of [
      [1_000_000n, RATE_23],
      [1_074_882n, 0n],
      [80_004n, RATE_23],
      [377_157n, RATE_8_PROJECTED],
    ] as const) {
      const p = projectFee(stake * HBAR + 12_345n, rateOld, R, terms30);
      const periods: FeePeriod[] = Array.from({ length: 30 }, (_, i) => ({
        period: 20793 + i,
        stakeHbar: stake,
        rateNew: R,
        rateOld,
      }));
      const a = assessFee(periods, { ...DEFAULT_FEE_TERMS, firstPeriod: 20793 }, p.forfeitNet);
      expect([a.extra, a.basis, a.fee]).toEqual([p.extra, p.basis, p.fee]);
    }
  });

  it("over 365 days equals one assessFee over the whole horizon; monthly assessments never sum above it", () => {
    const stake = 1_000_000n;
    const p = projectFee(stake * HBAR, RATE_23, R);
    const periods: FeePeriod[] = Array.from({ length: 365 }, (_, i) => ({
      period: 20793 + i,
      stakeHbar: stake,
      rateNew: R,
      rateOld: RATE_23,
    }));
    const terms = { ...DEFAULT_FEE_TERMS, firstPeriod: 20793 };
    expect(assessFee(periods, terms, p.forfeitNet).fee).toBe(p.fee);
    let monthly = 0n;
    for (let m = 0; m * 30 < 365; m++) {
      monthly += assessFee(periods.slice(m * 30, m * 30 + 30), terms, m === 0 ? p.forfeitNet : 0n).fee;
    }
    expect(monthly).toBeLessThanOrEqual(p.fee);
    expect(p.fee - monthly).toBeLessThan(13n); // at most one tinybar lost per monthly floor
  });
});

describe("USD conversion at $0.0446", () => {
  it("$5 is 112.10762332 HBAR (rounded up), and the conversion is exact", () => {
    expect(usdToTinybarCeil(parseDec("5"), PRICE)).toBe(11_210_762_332n);
    expect(tinybarToUsd(11_210_762_332n, PRICE)).toEqual({ unscaled: 11_210_762_332n * 446n, scale: 12 });
    expect(() => parseUsdPerHbar("0")).toThrow(RangeError);
    expect(() => parseUsdPerHbar("-0.04")).toThrow(RangeError);
  });
});

describe("paidTierThresholdHbar at today's rates and $0.0446 (Section 3.2)", () => {
  // The plan's thresholds ignore the forfeited day and use 0.0.8's published 4417. With forfeitDays = 0
  // they reproduce to the plan's rounding. Netting the forfeit raises the 0.0.23 and 0.0.8 thresholds.
  it("reproduces 41.2k / 79.8k / 372k exactly when the forfeit is not netted", () => {
    expect(paidTierThresholdHbar(0n, R, PRICE, undefined, NO_FORFEIT)).toBe(41_225n);
    expect(paidTierThresholdHbar(RATE_23, R, PRICE, undefined, NO_FORFEIT)).toBe(79_799n);
    expect(paidTierThresholdHbar(RATE_8_PUBLISHED, R, PRICE, undefined, NO_FORFEIT)).toBe(372_296n);
  });

  it("with the forfeit netted: removed node 41,225 (+0.06%), 0.0.23 80,004 (+0.26%), 0.0.8 377,157–380,672 (+1.4–2.3%)", () => {
    const removed = paidTierThresholdHbar(0n, R, PRICE);
    const n23 = paidTierThresholdHbar(RATE_23, R, PRICE);
    const n8proj = paidTierThresholdHbar(RATE_8_PROJECTED, R, PRICE);
    const n8pub = paidTierThresholdHbar(RATE_8_PUBLISHED, R, PRICE);
    expect([removed, n23, n8proj, n8pub]).toEqual([41_225n, 80_004n, 377_157n, 380_672n]);
    // Tolerance against the plan's figures: 0.1% where nothing is forfeited, 0.5% on 0.0.23, 3% on 0.0.8.
    expect(within(removed ?? 0n, 41_200n, 10n)).toBe(true);
    expect(within(n23 ?? 0n, 79_800n, 50n)).toBe(true);
    expect(within(n8proj ?? 0n, 372_000n, 300n)).toBe(true);
    expect(within(n8pub ?? 0n, 372_000n, 300n)).toBe(true);
  });

  it("is the exact boundary: the threshold qualifies and one HBAR less does not", () => {
    for (const rateOld of [0n, RATE_23, RATE_8_PROJECTED, RATE_8_PUBLISHED]) {
      const t = paidTierThresholdHbar(rateOld, R, PRICE) ?? 0n;
      expect(decideTier(t * HBAR, rateOld, R, PRICE).tier).toBe("paid");
      expect(decideTier((t - 1n) * HBAR + 99_999_999n, rateOld, R, PRICE).tier).toBe("free");
    }
  });

  it("is undefined when there is no positive basis", () => {
    expect(paidTierThresholdHbar(R, R, PRICE)).toBeUndefined();
    expect(paidTierThresholdHbar(4967n, 4966n, PRICE)).toBeUndefined();
  });
});

describe("decideTier", () => {
  it("real account 0.0.10223690 (1,074,882 HBAR on removed node 27): paid, allowance = 292.31 HBAR ≈ $13.04", () => {
    const a = account("0.0.10223690");
    expect(a.staked_node_id).toBe(27);
    expect(findNode(snapshot, 27)).toBeUndefined();
    const d = decideTier(a.balance.balance, 0n, R, PRICE);
    expect(d.tier).toBe("paid");
    expect(d.reason).toBe("meets-floor");
    expect(d.projection.stakeHbar).toBe(1_074_882n);
    expect(d.allowance).toBe((1_074_882n * 4967n * 365n * 1500n) / 10_000n);
    expect(d.allowance).toBe(d.projection.fee);
  });

  it("10k HBAR on 0.0.23 is free tier: about 14 HBAR a year, below $5 (Section 3.2 wallet-notes example)", () => {
    const d = decideTier(10_000n * HBAR, RATE_23, R, PRICE);
    expect(d.tier).toBe("free");
    expect(d.reason).toBe("below-floor");
    expect(d.projection.fee).toBe(1_401_283_500n); // 14.01 HBAR ≈ $0.62
    expect(d.allowance).toBe(0n);
  });

  it("no gain is free tier with reason no-gain", () => {
    const d = decideTier(100_000_000n * HBAR, R, R, PRICE);
    expect([d.tier, d.reason, d.allowance]).toEqual(["free", "no-gain", 0n]);
  });

  it("the floor moves with the price: the same holder is paid at $0.0446 and free at $0.02", () => {
    expect(decideTier(50_000n * HBAR, 0n, R, PRICE).tier).toBe("paid");
    expect(decideTier(50_000n * HBAR, 0n, R, parseUsdPerHbar("0.02")).tier).toBe("free");
  });
});

describe("allowanceFor", () => {
  it("is exactly the projected 12-month fee, never more", () => {
    const p = projectFee(1_000_000n * HBAR, RATE_23, R);
    expect(allowanceFor(p)).toBe(p.fee);
    expect(allowanceFor(projectFee(1_000_000n * HBAR, R, R))).toBe(0n);
  });
});

describe("pullLimit", () => {
  const now = 1_796_515_200; // 2026-12-06 00:00 UTC
  const base = { assessed: 22_351_500_000n, remainingAllowance: 271_943_250_000n, now };

  it("pulls the full assessed fee when nothing limits it", () => {
    expect(pullLimit({ ...base, balance: 107_488_236_357_354n })).toEqual({
      amount: base.assessed,
      reasons: [],
    });
    expect(pullLimit({ ...base, lastPullAt: now - 30 * SECONDS_PER_DAY })).toEqual({
      amount: base.assessed,
      reasons: [],
    });
  });

  it("blocks a second pull within 30 days and says when the next is allowed", () => {
    const lastPullAt = now - 30 * SECONDS_PER_DAY + 1;
    expect(pullLimit({ ...base, lastPullAt })).toEqual({
      amount: 0n,
      reasons: ["pulled-within-window"],
      nextPullAt: now + 1,
    });
  });

  it("caps at the remaining allowance and at the holder's balance, whichever is lower", () => {
    expect(pullLimit({ ...base, remainingAllowance: 1_000n })).toEqual({
      amount: 1_000n,
      reasons: ["remaining-allowance"],
    });
    expect(pullLimit({ ...base, balance: 500n })).toEqual({ amount: 500n, reasons: ["holder-balance"] });
    expect(pullLimit({ ...base, remainingAllowance: 0n, balance: 500n })).toEqual({
      amount: 0n,
      reasons: ["remaining-allowance", "holder-balance"],
    });
  });

  it("never pulls above the assessed amount, and nothing when nothing is assessed", () => {
    expect(pullLimit({ ...base, assessed: 5n }).amount).toBe(5n);
    expect(pullLimit({ ...base, assessed: 0n })).toEqual({ amount: 0n, reasons: ["nothing-assessed"] });
    expect(pullLimit({ ...base, assessed: -5n })).toEqual({ amount: 0n, reasons: ["nothing-assessed"] });
  });

  it("rejects negative allowance or balance", () => {
    expect(() => pullLimit({ ...base, remainingAllowance: -1n })).toThrow(RangeError);
    expect(() => pullLimit({ ...base, balance: -1n })).toThrow(RangeError);
  });
});
