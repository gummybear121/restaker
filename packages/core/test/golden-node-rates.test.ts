import { describe, expect, it } from "vitest";
import { nodeRate } from "../src/node-rate.ts";
import { buildSnapshot } from "../src/snapshot.ts";
import { fixturePeriods, loadSnapshotFixture } from "./fixtures.ts";

/**
 * Golden test, build plan Section 5 Phase 1:
 * for every node and every archived day D, nodeRate(R published in D+1, stake_rewarded in D, max_stake)
 * must equal reward_rate_start in snapshot D+1, exactly as an integer.
 * Real mainnet snapshots only; the test grows as the archive grows.
 */
const periods = fixturePeriods();
const pairs = periods
  .filter((p) => periods.includes(p + 1))
  .map((p) => {
    const a = loadSnapshotFixture(p);
    const b = loadSnapshotFixture(p + 1);
    return [p, buildSnapshot(a.stake, a.nodePages), buildSnapshot(b.stake, b.nodePages)] as const;
  });

describe("golden node rates on consecutive archived mainnet periods", () => {
  if (pairs.length === 0) {
    it.todo("needs two consecutive archived periods (first pair: 20792 → 20793 after 2026-12-06 00:00 UTC)");
    return;
  }

  it.each(pairs)("period %i: every node's published rate equals nodeRate()", (_p, day, next) => {
    let checked = 0;
    for (const n of day.nodes) {
      const published = next.nodes.find((x) => x.nodeId === n.nodeId);
      if (!published) continue; // removed overnight; covered by the node-event watcher
      const predicted = nodeRate({
        networkRate: next.previousRate,
        stakeRewardStart: n.stakeRewarded,
        maxStake: n.maxStake,
      });
      expect({ nodeId: n.nodeId, rate: predicted }).toEqual({
        nodeId: n.nodeId,
        rate: published.rewardRateStart,
      });
      checked += 1;
    }
    expect(checked).toBeGreaterThan(0);
  });
});
