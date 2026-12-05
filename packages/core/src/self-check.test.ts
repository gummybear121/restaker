import { describe, expect, it } from "vitest";
import { loadSnapshotFixture } from "../test/fixtures.ts";
import { checkPublishedRate, observeV10, settleV10, type V10Observation } from "./self-check.ts";
import { buildSnapshot } from "./snapshot.ts";

const fx = loadSnapshotFixture(20792);
const snap = buildSnapshot(fx.stake, fx.nodePages);

describe("checkPublishedRate on the real period-20792 snapshot", () => {
  it("reproduces the published 4967 for 2026-12-04 exactly (reserve above threshold, so b = 1)", () => {
    const c = checkPublishedRate(snap);
    expect(c.period).toBe(20791);
    expect(c.computedMin).toBe(4967n);
    expect(c.computedMax).toBe(4967n);
    expect(c.ok).toBe(true);
    expect(c.exact).toBe(true);
  });

  it("flags a published rate the formula cannot produce", () => {
    expect(
      checkPublishedRate({ ...snap, previousRate: 4968n, maxTotalReward: 4968n * 8_962_540_421n }).ok,
    ).toBe(false);
  });
});

describe("observeV10", () => {
  it("needs consecutive periods", () => {
    expect(() => observeV10(snap, snap)).toThrow(/consecutive/);
  });

  it("classifies T − Σ live", () => {
    const next = (T: bigint) => ({ ...snap, period: 20793, previousRewardedStakeHbar: T });
    expect(observeV10(snap, next(8_602_426_730n + 339_160_000n)).verdict).toBe("removed-stake-counts");
    expect(observeV10(snap, next(8_602_426_730n + 5n)).verdict).toBe("removed-stake-excluded");
    expect(observeV10(snap, next(8_602_426_730n + 50_000_000n)).verdict).toBe("unclear");
  });
});

describe("settleV10", () => {
  const obs = (verdict: V10Observation["verdict"]): V10Observation => ({
    period: 0,
    rewardedStakeHbar: 0n,
    liveRewardedStakeHbar: 0n,
    hiddenStakeHbar: 0n,
    verdict,
  });

  it("needs three agreeing days in a row", () => {
    expect(settleV10([obs("removed-stake-counts"), obs("removed-stake-counts")])).toBe("unclear");
    expect(
      settleV10([
        obs("unclear"),
        obs("removed-stake-counts"),
        obs("removed-stake-counts"),
        obs("removed-stake-counts"),
      ]),
    ).toBe("removed-stake-counts");
    expect(settleV10([obs("removed-stake-counts"), obs("unclear"), obs("removed-stake-counts")])).toBe(
      "unclear",
    );
  });
});
