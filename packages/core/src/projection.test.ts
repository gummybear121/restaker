import { describe, expect, it } from "vitest";
import { loadSnapshotFixture } from "../test/fixtures.ts";
import { projectAfterMoves } from "./projection.ts";
import { buildSnapshot } from "./snapshot.ts";

const fx = loadSnapshotFixture(20792);
const snap = buildSnapshot(fx.stake, fx.nodePages);
const HBAR = 100_000_000n;
const R = 4967n;
const sum = (m: Map<number, { stakeRewarded: bigint }>) =>
  [...m.values()].reduce((s, n) => s + n.stakeRewarded, 0n);

// node_id 20 = 0.0.23 (930,662,699 HBAR); `roomy` is the first node under 300M
const roomy = snap.nodes.find((n) => n.stakeRewarded < 300_000_000n * HBAR);

describe("projectAfterMoves on the real period-20792 snapshot", () => {
  it("with no moves, reproduces the cap math per node", () => {
    const p = projectAfterMoves(snap.nodes, [], R);
    expect(p.get(20)?.rate).toBe((R * 450_000_000n * HBAR) / 93_066_269_900_000_000n); // 0.0.23 → 2401
    expect(p.get(20)?.rate).toBe(2401n);
    expect(sum(p)).toBe(snap.liveRewardedStake);
  });

  it("raises 0.0.23's rate as stake leaves it (crowding update, Section 3.3 step 6)", () => {
    if (!roomy) throw new Error("fixture has no roomy node");
    const before = projectAfterMoves(snap.nodes, [], R).get(20)?.rate ?? 0n;
    const after = projectAfterMoves(
      snap.nodes,
      [{ from: 20, to: roomy.nodeId, stake: 100_000_000n * HBAR }],
      R,
    );
    expect(after.get(20)?.rate).toBeGreaterThan(before);
    expect(after.get(roomy.nodeId)?.rate).toBe(R);
  });

  it("conserves live stake between live nodes and adds stake moved off removed nodes", () => {
    if (!roomy) throw new Error("fixture has no roomy node");
    const live = projectAfterMoves(snap.nodes, [{ from: 20, to: roomy.nodeId, stake: 5n * HBAR }], R);
    expect(sum(live)).toBe(snap.liveRewardedStake);
    const fromRemoved = projectAfterMoves(snap.nodes, [{ from: 27, to: roomy.nodeId, stake: 5n * HBAR }], R);
    expect(sum(fromRemoved)).toBe(snap.liveRewardedStake + 5n * HBAR);
  });

  it("refuses a removed target and over-withdrawal", () => {
    expect(() => projectAfterMoves(snap.nodes, [{ from: 20, to: 27, stake: HBAR }], R)).toThrow(/not live/);
    expect(() => projectAfterMoves(snap.nodes, [{ from: 0, to: 20, stake: 10n ** 20n }], R)).toThrow(
      /less rewarded/,
    );
  });
});
