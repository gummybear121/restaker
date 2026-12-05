import { describe, expect, it } from "vitest";
import { loadSnapshotFixture } from "../test/fixtures.ts";
import type { BacktestDay, BacktestMember } from "./backtest.ts";
import { backtestWfV1 } from "./backtest.ts";
import { WF_V1_PARAMS } from "./move-economics.ts";
import { buildSnapshot } from "./snapshot.ts";
import type { NodeState } from "./snapshot.ts";

// Only one real day is archived so far, so these series are DERIVED from the real mainnet snapshot of
// period 20792 (R = 4967, 31 nodes): the same nodes re-dated day by day, with any edit stated per test.
// They test the harness's accounting, not wf-v1's real-world performance (that needs the back-fill).
const raw = loadSnapshotFixture(20792);
const real = buildSnapshot(raw.stake, raw.nodePages);
const R = real.previousRate;
const HBAR = 100_000_000n;

function series(days: number, edit?: (dayIndex: number, n: NodeState) => NodeState): BacktestDay[] {
  return Array.from({ length: days }, (_, i) => ({
    snapshot: {
      period: real.period + i,
      previousRate: R,
      nodes: real.nodes.map((n) => (edit ? edit(i, n) : n)),
    },
  }));
}

// The real account on removed node 27 (1,074,882 whole HBAR on 2026-12-05).
const removed: BacktestMember = {
  clientId: "a",
  accountId: "0.0.10223690",
  startNode: 27,
  stake: 107_488_236_357_354n,
};
const onNode20: BacktestMember = {
  clientId: "b",
  accountId: "0.0.2",
  startNode: 20,
  stake: 50_000_000n * HBAR,
};

describe("backtestWfV1 (derived series)", () => {
  it("removed-node stake: moves on day one, forfeits nothing, gains R every later day", () => {
    const r = backtestWfV1(series(6), [removed]);
    expect(r.scoredDays).toBe(5);
    expect(r.moves).toMatchObject([
      { clientId: "a", period: 20792, from: 27, to: 49, breached: false, reversed: false },
    ]);
    expect(r.forfeited).toBe(0n);
    expect(r.uplift).toBe(1_074_882n * R * 4n);
  });

  it("over-cap stake: the forfeited day is netted, and over-cap stake on the network falls by the moved amount", () => {
    const r = backtestWfV1(series(6), [onNode20]);
    expect(r.moves).toHaveLength(1);
    const gainPerDay = 50_000_000n * (R - 2401n);
    const forfeit = 50_000_000n * 2401n;
    expect(r.forfeited).toBe(forfeit);
    expect(r.uplift).toBe(gainPerDay * 4n - forfeit);
    expect(r.days[0]?.overCapSimulated).toBe(r.days[0]?.overCapBaseline);
    expect(r.days[1]?.overCapSimulated).toBe((r.days[1]?.overCapBaseline ?? 0n) - onNode20.stake);
  });

  it("with forfeitDays = 0 (if V8 shows no forfeit) the mover keeps the old rate on the move day", () => {
    const r = backtestWfV1(series(3), [onNode20], { params: { ...WF_V1_PARAMS, forfeitDays: 0n } });
    expect(r.forfeited).toBe(0n);
    expect(r.uplift).toBe(50_000_000n * (R - 2401n));
  });

  it("counts a breach when the target goes over its cap inside the horizon, and a reversal when the client moves again", () => {
    // Edit: from day 2 on, node 49 receives an outside inflow of twice its max_stake.
    const days = series(35, (i, n) =>
      n.nodeId === 49 && i >= 2 ? { ...n, stakeRewarded: n.stakeRewarded + 2n * n.maxStake } : n,
    );
    const r = backtestWfV1(days, [removed]);
    expect(r.moves.map((m) => [m.period, m.from, m.to])).toEqual([
      [20792, 27, 49],
      [20792 + 30, 49, 43], // allowed again after the 30-day limit
    ]);
    expect(r.moves[0]).toMatchObject({ breached: true, reversed: true });
    expect(r.breaches).toBe(1);
    expect(r.reversals).toBe(1);
  });

  it("refuses a series with a gap or fewer than two snapshots", () => {
    const s = series(3);
    expect(() =>
      backtestWfV1(
        [s[0], s[2]].filter((d): d is BacktestDay => d !== undefined),
        [removed],
      ),
    ).toThrow(/gap/);
    expect(() => backtestWfV1(s.slice(0, 1), [removed])).toThrow(/at least two/);
  });
});
