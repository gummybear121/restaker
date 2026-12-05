import type { CheckResult, Segment } from "./checker.ts";
import type { Period, Tinybar } from "./units.ts";

/**
 * Aggregate statistics of an account crawl (build plan Section 5, Phase 2 task A step 4: "aggregate
 * segment statistics, published as public numbers"). Only totals: no individual account appears.
 */
export interface SegmentTotals {
  accounts: number;
  /** Σ whole-HBAR stake. */
  stakeHbar: bigint;
  /** Σ reward lost per year at today's rates versus the network rate, tinybar. */
  lossPerYear: Tinybar;
}

export interface RemovedNodeTotals extends SegmentTotals {
  nodeId: number;
}

export interface ScanSummary {
  period: Period;
  accounts: number;
  segments: Record<Segment, SegmentTotals>;
  /** Stake still earning nothing on node IDs that left the network, largest first. */
  removedNodes: RemovedNodeTotals[];
}

const SEGMENTS: readonly Segment[] = [
  "removed",
  "over-cap",
  "stale",
  "watch",
  "declined",
  "not-node-staked",
  "fine",
];

const zero = (): SegmentTotals => ({ accounts: 0, stakeHbar: 0n, lossPerYear: 0n });

function add(t: SegmentTotals, r: CheckResult): void {
  t.accounts += 1;
  t.stakeHbar += r.stakeHbar;
  t.lossPerYear += r.lossPerYear;
}

/** Streaming accumulator, so a 100k-account crawl never has to be held in memory. */
export class ScanAccumulator {
  private readonly segments = Object.fromEntries(SEGMENTS.map((s) => [s, zero()])) as Record<
    Segment,
    SegmentTotals
  >;
  private readonly removed = new Map<number, SegmentTotals>();
  private count = 0;

  readonly period: Period;

  constructor(period: Period) {
    this.period = period;
  }

  add(r: CheckResult): void {
    if (r.period !== this.period) {
      throw new RangeError(`result for period ${r.period} in a scan of period ${this.period}`);
    }
    this.count += 1;
    add(this.segments[r.segment], r);
    if (r.segment === "removed" && r.stakedNodeId !== null) {
      let t = this.removed.get(r.stakedNodeId);
      if (!t) this.removed.set(r.stakedNodeId, (t = zero()));
      add(t, r);
    }
  }

  summary(): ScanSummary {
    const removedNodes = [...this.removed.entries()]
      .map(([nodeId, t]) => ({ nodeId, ...t }))
      .sort((a, b) => (a.stakeHbar > b.stakeHbar ? -1 : a.stakeHbar < b.stakeHbar ? 1 : a.nodeId - b.nodeId));
    const segments = Object.fromEntries(SEGMENTS.map((s) => [s, { ...this.segments[s] }])) as Record<
      Segment,
      SegmentTotals
    >;
    return { period: this.period, accounts: this.count, segments, removedNodes };
  }
}
