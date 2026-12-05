import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parseMirrorJson } from "./mirror/json.ts";
import type { OracleObservation } from "./rate-oracle.ts";
import {
  mergeOracleRates,
  oracleObservations,
  rateFromPayout,
  RewardsPageSchema,
  singlePeriodPayouts,
} from "./rate-oracle.ts";

// Real: the last five staking payouts of 0.0.10928850 (on node 20, 0.0.23), archived 2026-12-05.
const DIR = join(import.meta.dirname, "..", "test", "fixtures", "mainnet", "pd-20792");
const payouts = RewardsPageSchema.parse(
  parseMirrorJson(readFileSync(join(DIR, "rewards-0.0.10928850.json"), "utf8")),
).rewards.map((r) => ({ timestamp: r.timestamp, amount: r.amount }));
// Real mirror balances of 0.0.10928850 (read 2026-12-05): at 2026-12-04 00:00 UTC, and after that day's payout.
const BALANCE_START_20791 = 79_065_230_519_375_127n;
const BALANCE_AFTER_PAYOUT = 79_067_128_548_947_928n;

describe("rate oracle", () => {
  it("a daily payout pays the period before it, alone", () => {
    const single = singlePeriodPayouts(payouts);
    expect(single.map((p) => p.period)).toEqual([20788, 20789, 20790, 20791]);
    expect(single.at(-1)).toMatchObject({ period: 20791, amount: 1_898_356_184_305n });
  });

  it("the 2026-12-05 payout over whole HBAR at the start of 20791 is exactly 2401, node 20's published rate", () => {
    expect(rateFromPayout(1_898_356_184_305n, BALANCE_START_20791)).toEqual({ ok: true, rate: 2401n });
  });

  it("rejects instead of rounding when the stake is wrong", () => {
    expect(rateFromPayout(1_898_356_184_305n, BALANCE_AFTER_PAYOUT)).toEqual({
      ok: false,
      reason: "not-exact",
    });
    expect(rateFromPayout(1n, 99_999_999n)).toEqual({ ok: false, reason: "no-stake" });
    expect(rateFromPayout(6_850n * 10n, 10n * 100_000_000n)).toEqual({ ok: false, reason: "above-max-rate" });
  });

  it("skips multi-period payouts and periods before the last staking change", () => {
    // Without the 12-04 payout, the 12-05 one pays two periods and is skipped; 12-02 → 12-03 pays 20789.
    const gap = [payouts[0], payouts[2], payouts[3]].filter((p) => p !== undefined);
    expect(singlePeriodPayouts(gap).map((p) => p.period)).toEqual([20789]);
    const r = oracleObservations({
      accountId: "0.0.10928850",
      nodeId: 20,
      payouts,
      balanceAtStart: (p) => (p === 20791 ? BALANCE_START_20791 : undefined),
      stakedSince: 20789,
    });
    expect(r.observations.map((o) => [o.period, o.rate])).toEqual([[20791, 2401n]]);
    expect(r.rejections.map((x) => [x.period, x.reason])).toEqual([
      [20788, "before the account's last staking change (period 20789)"],
      [20789, "balance at period start unknown"],
      [20790, "balance at period start unknown"],
    ]);
  });

  it("drops a node-period on which two oracles disagree", () => {
    const o = (accountId: string, rate: bigint, period = 20791): OracleObservation => ({
      accountId,
      nodeId: 20,
      period,
      rate,
      stakeHbar: 1n,
      amount: rate,
      payoutTimestamp: "0.000000000",
    });
    const m = mergeOracleRates([o("a", 2401n), o("b", 2401n), o("a", 2400n, 20790), o("b", 2399n, 20790)]);
    expect([...(m.rates.get(20) ?? [])]).toEqual([[20791, 2401n]]);
    expect(m.conflicts).toEqual([{ nodeId: 20, period: 20790, rates: [2399n, 2400n] }]);
  });
});
