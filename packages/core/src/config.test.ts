import { describe, expect, it } from "vitest";
import { configMismatches, DEFAULT_STAKING_CONFIG } from "./config.ts";

// Values published by mainnet /api/v1/network/stake for period 2026-12-05
// (staking_period.from 1796428800). Real data, copied from the archived snapshot.
const mainnet20792 = {
  maxStakeRewarded: 650_000_000_000_000_000n,
  rewardBalanceThreshold: 8_500_000_000_000_000n,
  startThreshold: 25_000_000_000_000_000n,
  periodMins: 1440,
  numStoredPeriods: 365,
};

describe("DEFAULT_STAKING_CONFIG", () => {
  it("matches every property mainnet publishes for 2026-12-05", () => {
    expect(configMismatches(DEFAULT_STAKING_CONFIG, mainnet20792)).toEqual([]);
  });

  it("reports drift by property name", () => {
    expect(configMismatches(DEFAULT_STAKING_CONFIG, { ...mainnet20792, periodMins: 1 })).toEqual([
      "periodMins",
    ]);
  });

  it("is frozen", () => {
    expect(Object.isFrozen(DEFAULT_STAKING_CONFIG)).toBe(true);
  });
});
