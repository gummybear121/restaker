import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FeeAssessment, LedgerMessage, Proposal, Snapshot } from "@restaker/core";
import {
  algoLedgerMessage,
  allowanceLedgerMessage,
  capitalLedgerMessage,
  correctionLedgerMessage,
  costLedgerMessage,
  decisionLedgerMessage,
  encodeLedgerMessage,
  feeAssessedLedgerMessage,
  feeCollectedLedgerMessage,
  moveExecutedLedgerMessage,
  periodStartSeconds,
  pnlDailyLedgerMessage,
  pnlForPeriod,
  snapshotLedgerMessage,
} from "@restaker/core";
import { createDb, ledgerOutbox } from "@restaker/db";
import type { ArchivedFile } from "@restaker/hedera";
import { sha256Hex, snapshotDigest } from "@restaker/hedera";
import { inArray } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { migrateDatabase } from "../../../../packages/db/src/migrate.ts";
import { FileArchive } from "../archive/file-archive.ts";
import { loadArchivedSnapshot } from "./report.ts";
import type { LedgerSource, MetricsStore } from "./weekly-metrics.ts";
import {
  archiveMetricsSnapshots,
  formatWeeklyMetrics,
  outboxLedger,
  pct,
  runWeeklyMetrics,
  suppressCounts,
  topicLedger,
  WeeklyMetricsError,
} from "./weekly-metrics.ts";

// Real mainnet period 20792 (2026-12-05) and a period 20793 built from real texts (the real
// /network/stake, 20792's node pages moved one period on) with node 49 pushed to 430M HBAR overnight.
const PD = 20_792;
const WEEK_END = PD + 6;
const FX = join(import.meta.dirname, "../../../../packages/core/test/fixtures/mainnet/pd-20792");
const fx = (name: string) => readFileSync(join(FX, name), "utf8");
const STAKE_20793 =
  '{"max_stake_rewarded":650000000000000000,"max_staking_reward_rate_per_hbar":4971,"max_total_reward":44518118978709,"node_reward_fee_fraction":0.1,"reserved_staking_rewards":2141739454771840,"reward_balance_threshold":8500000000000000,"stake_total":1350098112000000000,"staking_period":{"from":"1796515200.000000000","to":"1796601600.000000000"},"staking_period_duration":1440,"staking_periods_stored":365,"staking_reward_fee_fraction":0.1,"staking_reward_rate":44518118978709,"staking_start_threshold":25000000000000000,"unreserved_staking_reward_balance":9751336277326320}';
const HBAR = 100_000_000n;

const file = (name: string, text: string): ArchivedFile => ({
  name,
  url: `https://mirror.test/${name}`,
  source: "test",
  fetchedAt: "2026-12-06T00:05:00.000Z",
  sha256: sha256Hex(text),
  text,
});

function buildArchive(dir: string): FileArchive {
  const archive = new FileArchive(dir);
  const real = ["network-stake.json", "network-nodes-1.json", "network-nodes-2.json"].map((n) =>
    file(n, fx(n)),
  );
  archive.writeSnapshot(PD, snapshotDigest(real), real);
  const shift = (t: string) =>
    t
      .replaceAll("1796515200.000000000", "1796601600.000000000")
      .replaceAll("1796428800.000000000", "1796515200.000000000");
  const pages = [fx("network-nodes-1.json"), fx("network-nodes-2.json")].map(shift);
  pages[1] =
    pages[1]?.replace('"stake_rewarded":159897300000000', '"stake_rewarded":43000000000000000') ?? "";
  const next = [
    file("network-stake.json", STAKE_20793),
    file("network-nodes-1.json", pages[0] ?? ""),
    file("network-nodes-2.json", pages[1]),
  ];
  archive.writeSnapshot(PD + 1, snapshotDigest(next), next);
  return archive;
}

// Holders: two by account ID, the rest by salted hash (the ledger's privacy option).
const A = "0.0.9100001";
const B = "h:00112233445566778899aabbccddeeff";
const C = "0.0.9100003";
const D = "h:ffeeddccbbaa99887766554433221100";
const E = "0.0.9100005";
const F = "0.0.9100006";
const at = (pd: number) => new Date((periodStartSeconds(pd) + 3_600) * 1000);
const tx = (n: number, pd: number) =>
  `0.0.9100099-${periodStartSeconds(pd) + 60}-${String(n).padStart(9, "0")}`;
const SHA = "a".repeat(64);

function proposal(
  accountId: string,
  fromNode: number,
  toNode: number,
  hbar: bigint,
  period: number,
): Proposal {
  return {
    clientId: accountId,
    accountId,
    fromNode,
    fromRemoved: false,
    toNode,
    stake: hbar * HBAR,
    rateOld: 0n,
    rateNew: 4_967n,
    projectedDailyGain: hbar * 4_967n,
    forfeit: 0n,
    breakevenDays: 0n,
    algoVersion: "wf-v1.0.0",
    snapshotHash: SHA,
    period,
  };
}

function assessment(pdFrom: number, pdTo: number, extra: bigint, forfeitNet: bigint): FeeAssessment {
  const basis = extra > forfeitNet ? extra - forfeitNet : 0n;
  return {
    periodFrom: pdFrom,
    periodTo: pdTo,
    extra,
    forfeitNet,
    basis,
    fee: (basis * 1_500n) / 10_000n,
    excluded: [],
  };
}

/** The test ledger (see the expectations in the first test for what each message is for). */
function ledger(s0: Snapshot, digest0: string, okNode: number): LedgerMessage[] {
  const asmA = feeAssessedLedgerMessage(
    A,
    assessment(PD - 30, PD, 10_000_000n, 1_000_000n),
    [SHA],
    PD + 1,
    at(PD + 1),
  );
  const pull = feeCollectedLedgerMessage(A, 1_350_000n, tx(1, PD + 3), asmA.id, PD + 3, at(PD + 3));
  const msgs: LedgerMessage[] = [
    algoLedgerMessage("abcdef1234567", PD - 100, at(PD - 100)),
    snapshotLedgerMessage(s0, digest0, "test", at(PD)),
    // Decisions: A, B and C of PD; D (never moved) and F of PD + 1. E's decision went out in a set.
    decisionLedgerMessage(proposal(A, 27, 49, 1_000_000n, PD), at(PD), A),
    decisionLedgerMessage(proposal(B, 34, okNode, 2_000_000n, PD), at(PD), B),
    decisionLedgerMessage(proposal(C, 3, 20, 500n, PD), at(PD), C),
    decisionLedgerMessage(proposal(D, 3, okNode, 7_000n, PD + 1), at(PD + 1), D),
    decisionLedgerMessage(proposal(F, 27, okNode, 300n, PD + 1), at(PD + 1), F),
    {
      p: "restaker",
      v: 1,
      t: "decision_set",
      id: `decision_set:${PD + 1}`,
      pd: PD + 1,
      ts: at(PD + 1).toISOString(),
      root: "b".repeat(64),
      count: 60,
      algo: "wf-v1.0.0",
    },
    // Moves: A → 49 (430M HBAR the next morning: buffer), B → a roomy node (ok), C → 20 (over its
    // cap), E → 27 (removed, no decision of its own), F lands on PD + 1 (snapshot PD + 2 not archived).
    moveExecutedLedgerMessage({ holder: A, from: 27, to: 49, tx: tx(2, PD), dec: "p-a" }, PD, at(PD)),
    moveExecutedLedgerMessage({ holder: B, from: 34, to: okNode, tx: tx(3, PD), dec: "p-b" }, PD, at(PD)),
    moveExecutedLedgerMessage({ holder: C, from: 3, to: 20, tx: tx(4, PD), dec: "p-c" }, PD, at(PD)),
    moveExecutedLedgerMessage({ holder: E, from: 3, to: 27, tx: tx(5, PD), dec: "p-e" }, PD, at(PD)),
    moveExecutedLedgerMessage(
      { holder: F, from: 27, to: okNode, tx: tx(6, PD + 1), dec: "p-f" },
      PD + 1,
      at(PD + 1),
    ),
    // Fees: A charged 1,350,000 and paid it (50,000 refunded later); B's extra did not cover the
    // forfeited day (fee 0); C's earlier assessment (before the week) is still outstanding.
    asmA,
    feeAssessedLedgerMessage(
      B,
      assessment(PD - 29, PD + 1, 2_000_000n, 3_000_000n),
      [SHA],
      PD + 2,
      at(PD + 2),
    ),
    feeAssessedLedgerMessage(C, assessment(PD - 50, PD - 20, 4_000_000n, 0n), [SHA], PD - 12, at(PD - 12)),
    pull,
    correctionLedgerMessage(pull.id, "over-pulled", tx(7, PD + 4), PD + 4, at(PD + 4), 50_000n),
    // Costs and capital
    costLedgerMessage("hcs", 12_345n, "tinybar", PD, at(PD + 1)),
    costLedgerMessage("x402_inference", 1_000n, "tinybar", PD + 2, at(PD + 2), { tx: tx(8, PD + 2) }),
    costLedgerMessage("infra_offchain", 5_000_000n, "usd_micros", PD + 2, at(PD + 2), {
      inv: "c".repeat(64),
    }),
    costLedgerMessage("hcs", 10_000n, "tinybar", PD - 2, at(PD - 1)),
    capitalLedgerMessage(100n * HBAR, "0.0.9100100", tx(9, PD), "seed", PD, at(PD)),
    // Allowances: A and B live before the churn window, C granted inside it; A and C revoked this week.
    allowanceLedgerMessage(A, 10n * HBAR, "granted", tx(10, PD - 32), PD - 32, at(PD - 32)),
    allowanceLedgerMessage(B, 10n * HBAR, "granted", tx(11, PD - 32), PD - 32, at(PD - 32)),
    allowanceLedgerMessage(C, 10n * HBAR, "granted", tx(12, PD - 12), PD - 12, at(PD - 12)),
    allowanceLedgerMessage(B, 20n * HBAR, "changed", tx(13, PD + 1), PD + 1, at(PD + 1)),
    allowanceLedgerMessage(A, 0n, "revoked", tx(14, PD + 3), PD + 3, at(PD + 3)),
    allowanceLedgerMessage(C, 0n, "revoked", tx(15, PD + 4), PD + 4, at(PD + 4)),
  ];
  // pnl_daily: PD as recomputed; PD + 1 published with a wrong rev.
  const good = pnlDailyLedgerMessage(pnlForPeriod(msgs, PD), at(PD + 1));
  const bad = { ...pnlDailyLedgerMessage(pnlForPeriod(msgs, PD + 1), at(PD + 2)), rev: "999" };
  return [...msgs, good, bad];
}

const memoryLedger =
  (messages: LedgerMessage[]): LedgerSource =>
  async () => ({ from: "outbox", messages, rejected: [] });

/** Mirror topic-message records of the messages, sequence 1.. in order. */
const topicRecords = (messages: LedgerMessage[]) =>
  messages.map((m, i) => ({
    consensus_timestamp: `${1_796_430_000 + i}.000000001`,
    sequence_number: i + 1,
    message: Buffer.from(encodeLedgerMessage(m), "utf8").toString("base64"),
    running_hash: "00",
    payer_account_id: "0.0.9100099",
    chunk_info: null,
  }));

const store: MetricsStore = {
  clientMix: async () => ({
    byTierStatus: [
      { tier: "free", status: "active", clients: 12 },
      { tier: "paid", status: "active", clients: 3 },
      { tier: "free", status: "onboarding", clients: 2 },
      { tier: "paid", status: "offboarded", clients: 1 },
    ],
    scanId: 1_796_600_000n,
    bySegmentTier: [
      { segment: "removed", tier: "free", clients: 6 },
      { segment: "over-cap", tier: "free", clients: 5 },
      { segment: null, tier: "free", clients: 3 },
      { segment: "removed", tier: "paid", clients: 3 },
    ],
  }),
  proposalStats: async () => ({
    byState: [
      { state: "executed", proposals: 6 },
      { state: "expired", proposals: 2 },
      { state: "open", proposals: 1 },
    ],
    signing: [
      { lagPeriods: 0, signSeconds: 600 },
      { lagPeriods: 0, signSeconds: 1_200 },
      { lagPeriods: 0, signSeconds: 3_600 },
      { lagPeriods: 1, signSeconds: null },
      { lagPeriods: 0, signSeconds: 7_200 },
      { lagPeriods: 1, signSeconds: 90_000 },
    ],
  }),
  executedMoves: async () => ({
    byPath: [
      { path: "direct", moves: 4, stake: 3_000_000n * HBAR },
      { path: "schedule", moves: 1, stake: 500n * HBAR },
      { path: "manual", moves: 1, stake: 300n * HBAR },
    ],
  }),
  feeCohort: async () => ({
    assessments: 3,
    assessedFee: 1_950_000n,
    collected: 1,
    collectedFee: 1_350_000n,
    pending: 0,
    failed: 1,
  }),
  costTotals: async () => [{ kind: "hcs", currency: "tinybar", entries: 7, amount: 12_345n }],
  removedNodeStake: async () => ({
    scanId: 1_796_600_000n,
    nodes: 3,
    accounts: 2_968,
    balance: 339_160_000n * HBAR,
  }),
};

let dir: string;
let archive: FileArchive;
let s0: Snapshot;
let s1: Snapshot;
let okNode: number;
let messages: LedgerMessage[];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "restaker-weekly-"));
  archive = buildArchive(join(dir, "archive"));
  s0 = loadArchivedSnapshot(archive, PD);
  s1 = loadArchivedSnapshot(archive, PD + 1);
  // A target with room in both snapshots: under max_stake × 0.9.
  const roomy = s1.nodes.find(
    (n) =>
      n.nodeId !== 49 &&
      n.stakeRewarded * 10n < n.maxStake * 8n &&
      s0.nodes.some((m) => m.nodeId === n.nodeId),
  );
  if (!roomy) throw new Error("fixture has no node with room");
  okNode = roomy.nodeId;
  messages = ledger(s0, archive.manifest(PD).sha256, okNode);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const overCap = (s: Snapshot) =>
  s.nodes.reduce((acc, n) => (n.stakeRewarded > n.maxStake ? acc + (n.stakeRewarded - n.maxStake) : acc), 0n);

describe("runWeeklyMetrics", () => {
  it("recomputes the week's money and count figures from the ledger and the archive", async () => {
    const r = await runWeeklyMetrics(
      { ledger: memoryLedger(messages), snapshots: archiveMetricsSnapshots(archive), store },
      { weekEnding: WEEK_END },
    );
    expect(r.week).toEqual({ from: PD, to: WEEK_END, fromDate: "2026-12-05", toDate: "2026-12-11" });
    expect(r.previousWeek).toMatchObject({ from: PD - 7, to: PD - 1 });
    const l = r.ledger;

    // HBAR moved: A + B + C + F matched to their decisions; E has none.
    expect(l.hbarMoved).toEqual({ moves: 5, matched: 4, unmatched: 1, tinybar: 3_000_800n * HBAR });

    // Realised extra reward: A (10M − 1M forfeit) and B (2M, under its 3M forfeit); C was before the week.
    expect(l.realisedExtraReward).toEqual({
      assessments: 2,
      extra: 12_000_000n,
      forfeitNet: 4_000_000n,
      basis: 9_000_000n,
      cumulativeExtra: 16_000_000n,
    });
    expect(l.fees.assessed).toEqual({ assessments: 2, zeroFee: 1, fee: 1_350_000n });
    expect(l.fees.collected).toEqual({ pulls: 1, fee: 1_350_000n, refunds: 50_000n, net: 1_300_000n });
    // Cohort: A's 1,350,000 and C's 600,000 assessed; 1,300,000 kept after the refund.
    expect(l.fees.collectionRate).toEqual({
      assessments: 2,
      assessed: 1_950_000n,
      collected: 1_300_000n,
      outstanding: 650_000n,
      pct: "66.67",
    });

    expect(l.allowances).toEqual({
      granted: 0,
      changed: 1,
      revocations: 2,
      activeAtEnd: 1,
      monthlyChurn: { from: WEEK_END - 29, to: WEEK_END, activeAtStart: 2, revoked: 1, pct: "50.00" },
    });
    expect(l.proposals).toEqual({
      decisions: 65,
      inSets: 60,
      accepted: 4,
      acceptancePct: "80.00",
      movesExecuted: 5,
    });

    // P&L by core pnlForPeriod: rev 1,350,000 − 50,000; tinybar costs 12,345 + 1,000; capital apart.
    expect(l.pnl).toMatchObject({
      rev: 1_300_000n,
      cost: 13_345n,
      costUsdMicros: 5_000_000n,
      net: 1_286_655n,
      capital: 100n * HBAR,
      cumRev: 1_300_000n,
      cumCost: 23_345n,
      cumNet: 1_276_655n,
    });
    expect(l.pnl.daily).toHaveLength(7);
    expect(l.pnl.daily[0]).toEqual({ pd: PD, rev: 0n, cost: 12_345n, net: -12_345n });

    // Coverage: only PD has a snapshot message (and it matches the archive); PD + 1's pnl_daily is wrong.
    expect(l.coverage).toMatchObject({
      snapshotPublished: 1,
      snapshotMatchesArchive: 1,
      pnlDailyPublished: 2,
      pnlDailyMatches: 1,
    });
    expect(l.coverage.problems).toContainEqual({
      pd: PD + 1,
      text: "pnl_daily differs from the replay in rev",
    });
    expect(l.coverage.problems).toContainEqual({ pd: PD + 2, text: "no snapshot message" });

    // Buffer breaches against the morning after: A buffer, C over-cap, E removed node 27; F not yet.
    expect(r.bufferBreaches).toEqual({
      source: "ledger+snapshot",
      checked: 4,
      notScored: 1,
      breaches: 3,
      byOutcome: { ok: 1, buffer: 1, "over-cap": 1, removed: 1 },
      bufferBps: [1_000],
    });

    // Network health from the archived snapshots.
    const h = r.networkHealth;
    expect(h.series.map((d) => d.archived)).toEqual([true, true, false, false, false, false, false]);
    expect(h.series[0]?.overCapExcess).toBe(overCap(s0));
    expect(h.series[0]?.overCapExcess).toBeGreaterThan(0n);
    expect(h.series[0]?.liveNodes).toBe(s0.nodes.length);
    expect(h.latest?.pd).toBe(PD + 1);
    expect(h.removedNodeStake).toMatchObject({ source: "db", nodes: 3, accounts: 2_968, period: 20_793 });

    // Deltas against the week before (one 10,000 HCS cost, three live allowances).
    expect(r.deltas).toMatchObject({
      "ledger.hbarMoved.moves": "5",
      "ledger.pnl.cost": "3345",
      "ledger.pnl.net": "1296655",
      "ledger.allowances.activeAtEnd": "-2",
      "bufferBreaches.breaches": "3",
    });
    expect(r.deltas).not.toHaveProperty("networkHealth.latest.overCapExcess");
    expect(r.inputs.snapshotsArchived).toEqual([PD, PD + 1]);
  });

  it("publishes the private figures aggregate-only, with small cells suppressed", async () => {
    const r = await runWeeklyMetrics(
      { ledger: memoryLedger(messages), snapshots: archiveMetricsSnapshots(archive), store },
      { weekEnding: WEEK_END },
    );
    expect(r.private).toEqual({
      source: "db",
      clients: {
        total: 18,
        // paid 4 is "<5"; free alone would give it away, so it is hidden.
        byTier: { free: "hidden", paid: "<5" },
        byStatus: { active: 15, onboarding: "<5", offboarded: "<5" },
        scanId: "1796600000",
        bySegment: { removed: 9, "over-cap": "hidden", unscanned: "<5" },
        bySegmentTier: {
          "removed/free": 6,
          "over-cap/free": 5,
          "unscanned/free": "<5",
          "removed/paid": "<5",
        },
      },
      proposals: {
        byState: { executed: 6, expired: "<5", open: "<5" },
        acceptancePct: "75.00",
        timeToSign: { samples: 6, medianPeriods: 0, medianSeconds: 3_600, p90Seconds: 90_000 },
      },
      executedMoves: {
        moves: 6,
        tinybar: 3_000_800n * HBAR,
        byPath: { direct: "<5", schedule: "<5", manual: "<5" },
      },
      feeCohort: {
        assessments: "<5",
        assessed: null,
        collected: null,
        pct: null,
        pendingPulls: 0,
        failedPulls: 1,
      },
      costs: [{ kind: "hcs", currency: "tinybar", entries: 7, amount: 12_345n }],
    });
    // 15 active clients: 13,345 tinybar and 5 USD of costs this week.
    expect(r.costPerClient).toEqual({
      source: "ledger+db",
      activeClients: 15,
      tinybar: 889n,
      usdMicros: 333_333n,
    });
    expect(JSON.stringify(r, (_k, v: unknown) => (typeof v === "bigint" ? v.toString() : v))).not.toMatch(
      /0\.0\.91000/,
    );
  });

  it("gives the same ledger figures when replayed from mirror topic records", async () => {
    const snapshots = archiveMetricsSnapshots(archive);
    const fromMemory = await runWeeklyMetrics(
      { ledger: memoryLedger(messages), snapshots },
      { weekEnding: WEEK_END },
    );
    const records = [...topicRecords(messages), { sequence_number: 999, message: "bm90IGpzb24=" }];
    const fromTopic = await runWeeklyMetrics(
      { ledger: topicLedger(records), snapshots },
      { weekEnding: WEEK_END },
    );
    expect(fromTopic.ledger).toEqual(fromMemory.ledger);
    expect(fromTopic.bufferBreaches).toEqual(fromMemory.bufferBreaches);
    expect(fromTopic.inputs.ledger).toMatchObject({ from: "topic", messages: messages.length, rejected: 1 });
    // No database: the private sections are absent, not guessed.
    expect(fromTopic.private).toBeNull();
    expect(fromTopic.costPerClient).toBeNull();
    expect(fromTopic.networkHealth.removedNodeStake).toBeNull();
  });

  it("defaults to the last complete period, writes JSON and a text summary, and skips deltas without history", async () => {
    const out = join(dir, "reports", "weekly.json");
    const r = await runWeeklyMetrics(
      {
        ledger: memoryLedger([]),
        snapshots: archiveMetricsSnapshots(archive),
        now: () => new Date("2026-12-07T08:00:00Z"),
      },
      { out },
    );
    // 2026-12-07 is period 20794: the last complete one is 20793.
    expect(r.week).toMatchObject({ from: PD - 5, to: PD + 1 });
    expect(r.previousWeek).toBeNull();
    expect(r.deltas).toBeNull();
    expect(r.ledger.hbarMoved.moves).toBe(0);
    expect(r.ledger.fees.collectionRate.pct).toBeNull();
    expect(r.networkHealth.latest?.overCapExcess).toBe(overCap(s1));

    const json = JSON.parse(readFileSync(out, "utf8")) as {
      kind: string;
      networkHealth: { series: { overCapExcess: string | null }[] };
    };
    expect(json.kind).toBe("restaker.weekly-metrics");
    expect(json.networkHealth.series.at(-1)?.overCapExcess).toBe(overCap(s1).toString());

    const text = formatWeeklyMetrics(r);
    expect(text).toContain("weekly-metrics 2026-11-30..2026-12-06");
    expect(text).toContain("buffer breaches 0 of 0 move(s) checked");
    await expect(
      runWeeklyMetrics(
        { ledger: memoryLedger([]), snapshots: archiveMetricsSnapshots(archive) },
        { weekEnding: 3 },
      ),
    ).rejects.toThrow(WeeklyMetricsError);
  });
});

describe("helpers", () => {
  it("rounds percentages half up and refuses a zero denominator", () => {
    expect(pct(2n, 3n)).toBe("66.67");
    expect(pct(1n, 8n)).toBe("12.50");
    expect(pct(0n, 5n)).toBe("0.00");
    expect(pct(1n, 0n)).toBeNull();
  });

  it("suppresses 1 to 4 and hides one more cell when a single one is small", () => {
    expect(suppressCounts({ a: 10, b: 0, c: 7 })).toEqual({ a: 10, b: 0, c: 7 });
    expect(suppressCounts({ a: 10, b: 2, c: 7 })).toEqual({ a: 10, b: "<5", c: "hidden" });
    expect(suppressCounts({ a: 10, b: 2, c: 1 })).toEqual({ a: 10, b: "<5", c: "<5" });
    expect(suppressCounts({ a: 3 })).toEqual({ a: "<5" });
  });
});

const ownerUrl = process.env["TEST_MIGRATION_DATABASE_URL"];
const appUrl = process.env["TEST_DATABASE_URL"];

describe.skipIf(!ownerUrl || !appUrl)("outboxLedger (live database)", () => {
  // Ids no job writes: cost:hcs of a far-future period, and a junk row.
  const FAR = 99_371;
  it("decodes pending, submitted and confirmed rows, leaves failed ones out and rejects junk", async () => {
    await migrateDatabase(ownerUrl ?? "");
    const conn = createDb(appUrl ?? "");
    const ok = costLedgerMessage("hcs", 42n, "tinybar", FAR, at(FAR));
    const failed = costLedgerMessage("hcs", 43n, "tinybar", FAR + 1, at(FAR + 1));
    const junk = `cost:hcs:${FAR}-junk`;
    const ids = new Set([ok.id, failed.id, junk]);
    const clean = () => conn.db.delete(ledgerOutbox).where(inArray(ledgerOutbox.msgId, [...ids]));
    try {
      await clean();
      await conn.db.insert(ledgerOutbox).values([
        { msgId: ok.id, payload: encodeLedgerMessage(ok), state: "confirmed", topicSeq: 1n },
        { msgId: failed.id, payload: encodeLedgerMessage(failed), state: "failed" },
        { msgId: junk, payload: "{not json" },
      ]);
      const input = await outboxLedger(conn.db)();
      expect(input.from).toBe("outbox");
      expect(input.messages.filter((m) => ids.has(m.id))).toEqual([ok]);
      expect(input.rejected.filter((x) => x.ref !== null && ids.has(x.ref)).map((x) => x.ref)).toEqual([
        junk,
      ]);
      expect(input.outbox?.failed).toBeGreaterThanOrEqual(1);
      expect(input.outbox?.confirmed).toBeGreaterThanOrEqual(1);
    } finally {
      await clean();
      await conn.close();
    }
  });
});
