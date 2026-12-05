import { describe, expect, it } from "vitest";
import { loadSnapshotFixture } from "../test/fixtures.ts";
import { buildSnapshot, findNode, SnapshotError } from "./snapshot.ts";

const fx = loadSnapshotFixture(20792);
const snap = buildSnapshot(fx.stake, fx.nodePages);

describe("buildSnapshot on real mainnet data (period 20792)", () => {
  it("opens period 20792 (2026-12-05)", () => {
    expect(snap.period).toBe(20792);
  });

  it("recovers the previous period's R and T", () => {
    expect(snap.previousRate).toBe(4967n);
    expect(snap.previousRewardedStakeHbar).toBe(8_962_540_421n);
  });

  it("sums live rewarded stake to 8,602,426,730 HBAR (the V10 baseline)", () => {
    expect(snap.liveRewardedStake / 100_000_000n).toBe(8_602_426_730n);
  });

  it("lists 31 live nodes in node_id order", () => {
    expect(snap.nodes).toHaveLength(31);
    const ids = snap.nodes.map((n) => n.nodeId);
    expect(ids).toEqual([...ids].sort((a, b) => a - b));
  });

  it("does not list removed node_ids 2, 3, 8, 13, 14, 16, 23, 24, 27, 28, 29", () => {
    for (const id of [2, 3, 8, 13, 14, 16, 23, 24, 27, 28, 29]) expect(findNode(snap, id)).toBeUndefined();
  });

  it("shows five nodes paid below R for the previous period (2026-12-04)", () => {
    const under = snap.nodes.filter((n) => n.rewardRateStart < snap.previousRate).map((n) => n.accountId);
    expect(under).toEqual(["0.0.4", "0.0.8", "0.0.15", "0.0.23", "0.0.34"]);
  });

  it("shows six nodes over the 450M cap at the start of this period (build plan Section 2.5)", () => {
    const over = snap.nodes.filter((n) => n.stakeRewarded > n.maxStake).map((n) => n.accountId);
    // 0.0.3 crossed the cap overnight (453.74M) and will pay below R for 2026-12-05.
    expect(over).toEqual(["0.0.3", "0.0.4", "0.0.8", "0.0.15", "0.0.23", "0.0.34"]);
  });
});

describe("buildSnapshot guards", () => {
  it("rejects an incomplete page set", () => {
    expect(() => buildSnapshot(fx.stake, fx.nodePages.slice(0, 1))).toThrow(SnapshotError);
  });

  it("rejects a repeated page", () => {
    const p2 = fx.nodePages[1] ?? "";
    expect(() => buildSnapshot(fx.stake, [p2, p2])).toThrow(/appears twice/);
  });

  it("rejects pages from a different staking period than /network/stake", () => {
    const shifted = fx.stake.replace(/1796428800\.000000000/g, "1796342400.000000000");
    expect(() => buildSnapshot(shifted, fx.nodePages)).toThrow(/is for period/);
  });
});
