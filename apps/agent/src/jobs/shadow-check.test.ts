import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AllocationClient, Snapshot } from "@restaker/core";
import { allocateWfV1, nodeRate } from "@restaker/core";
import { clients, createDb, proposals as proposalsTable } from "@restaker/db";
import type { ArchivedFile } from "@restaker/hedera";
import { Mirror, sha256Hex, snapshotDigest } from "@restaker/hedera";
import { inArray } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { migrateDatabase } from "../../../../packages/db/src/migrate.ts";
import {
  periodRoutes,
  startReplayServer,
  type ReplayServer,
} from "../../../../packages/hedera/test/replay-server.ts";
import { FileArchive } from "../archive/file-archive.ts";
import { loadArchivedSnapshot } from "./report.ts";
import type { ShadowProposal, SnapshotSource } from "./shadow-check.ts";
import {
  archiveSnapshots,
  checkShadowPeriod,
  dbShadowProposals,
  formatShadowReport,
  runShadowCheck,
  ShadowCheckError,
} from "./shadow-check.ts";
import { runSnapshotJob } from "./snapshot.ts";

// Real mainnet period 20792 (2026-12-05). 0.0.10223690 holds 1,074,882 HBAR on removed node 27.
// R the allocator used is 4967 (snapshot 20792); R paid for 20792 was 4971 (real snapshot 20793).
const PD = 20792;
const FX = join(import.meta.dirname, "../../../../packages/core/test/fixtures/mainnet/pd-20792");
const fx = (name: string) => readFileSync(join(FX, name), "utf8");
const REMOVED = "0.0.10223690";
/** A hypothetical client: 50M HBAR on node 20, the most crowded real node (206.8% of max_stake). */
const CROWDED = "0.0.999300101";
const HBAR = 100_000_000n;
const R_20792 = 4_971n;
/** Period 20793's /network/stake as archived locally (pd-20793), as in reserve-monitor.test.ts. */
const STAKE_20793 =
  '{"max_stake_rewarded":650000000000000000,"max_staking_reward_rate_per_hbar":4971,"max_total_reward":44518118978709,"node_reward_fee_fraction":0.1,"reserved_staking_rewards":2141739454771840,"reward_balance_threshold":8500000000000000,"stake_total":1350098112000000000,"staking_period":{"from":"1796515200.000000000","to":"1796601600.000000000"},"staking_period_duration":1440,"staking_periods_stored":365,"staking_reward_fee_fraction":0.1,"staking_reward_rate":44518118978709,"staking_start_threshold":25000000000000000,"unreserved_staking_reward_balance":9751336277326320}';

let server: ReplayServer;
let dir: string;
let archive: FileArchive;
let s0: Snapshot;
let rows: ShadowProposal[];

beforeAll(async () => {
  server = await startReplayServer(periodRoutes(PD));
});
afterAll(() => server.close());
beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "restaker-shadow-"));
  archive = new FileArchive(dir);
  const mirror = new Mirror([{ name: "replay", baseUrl: server.baseUrl }], {
    retry: { sleep: async () => undefined },
  });
  await runSnapshotJob({ mirror, archive }, { period: PD });
  s0 = loadArchivedSnapshot(archive, PD);
  rows = proposalsFor(s0, PD);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

/** Runs the real allocator on a snapshot and turns its proposals into stored-proposal rows. */
function proposalsFor(
  snapshot: Snapshot,
  pd: number,
  state: ShadowProposal["state"] = "open",
): ShadowProposal[] {
  const account = JSON.parse(fx(`account-${REMOVED}.json`), (k, v: unknown) =>
    k === "balance" && typeof v === "number" ? BigInt(v) : v,
  ) as { balance: { balance: bigint }; staked_node_id: number };
  const cs: AllocationClient[] = [
    {
      clientId: REMOVED,
      accountId: REMOVED,
      stakedNodeId: account.staked_node_id,
      stake: account.balance.balance,
      declineReward: false,
    },
    {
      clientId: CROWDED,
      accountId: CROWDED,
      stakedNodeId: 20,
      stake: 50_000_000n * HBAR,
      declineReward: false,
    },
  ];
  const r = allocateWfV1({
    snapshot: { ...snapshot, period: pd },
    snapshotHash: "f".repeat(64),
    clients: cs,
  });
  return r.proposals.map((p) => ({
    id: `${pd}:${p.accountId}`,
    pd,
    accountId: p.accountId,
    fromNode: p.fromNode,
    toNode: p.toNode,
    stake: p.stake,
    rFrom: p.rateOld,
    rTo: p.rateNew,
    gainDay: p.projectedDailyGain,
    forfeit: p.forfeit,
    state,
  }));
}

/**
 * The snapshot after `prev`: R of prev's period is `rate`, reward_rate_start is what each node paid for
 * prev's period (protocol rule), and `stake` overrides a node's stake_rewarded (null: node gone).
 */
function nextOf(prev: Snapshot, rate: bigint, stake: Record<number, bigint | null> = {}): Snapshot {
  return {
    ...prev,
    period: prev.period + 1,
    previousRate: rate,
    nodes: prev.nodes
      .filter((n) => stake[n.nodeId] !== null)
      .map((n) => ({
        ...n,
        stakeRewarded: stake[n.nodeId] ?? n.stakeRewarded,
        rewardRateStart: nodeRate({
          networkRate: rate,
          stakeRewardStart: n.stakeRewarded,
          maxStake: n.maxStake,
        }),
      })),
  };
}

const memorySnapshots = (snaps: readonly Snapshot[]): SnapshotSource => ({
  periods: () => snaps.map((s) => s.period).sort((a, b) => a - b),
  load: (p) => snaps.find((s) => s.period === p),
});

const node = (s: Snapshot, id: number) => {
  const n = s.nodes.find((x) => x.nodeId === id);
  if (!n) throw new Error(`node ${id} not in ${s.period}`);
  return n;
};

describe("checkShadowPeriod on real mainnet period 20792", () => {
  it("the real allocator's proposals: removed client → node 43, crowded client → node 49", () => {
    expect(rows.map((r) => [r.accountId, r.fromNode, r.toNode, r.rFrom, r.rTo])).toEqual([
      [CROWDED, 20, 49, 2_401n, 4_967n],
      [REMOVED, 27, 43, 0n, 4_967n],
    ]);
  });

  it("no third-party flow: no breach, and the only error is R's drift 4967 → 4971", () => {
    const d = checkShadowPeriod({ period: PD, proposals: rows, prediction: s0, next: nextOf(s0, R_20792) });
    expect(d).toMatchObject({
      period: PD,
      mode: "shadow",
      bufferBps: 1_000n,
      predictionRate: 4_967n,
      realisedRate: R_20792,
      final: false,
      proposals: 2,
      breaches: 0,
      breachRatePct: "0.00",
      byOutcome: { ok: 2, buffer: 0, "over-cap": 0, removed: 0 },
      exactMatches: 0,
      criterion2: { eligible: 2, matched: 2 },
      meanToRateError: "-4.00",
      maxAbsToRateError: 4n,
    });
    const [crowded, removed] = d.checks;
    // 50M HBAR lands on node 49 (1,598,973 HBAR real stake): 11.46% full
    expect(crowded).toMatchObject({
      outcome: "ok",
      moved: true,
      targetStake: node(s0, 49).stakeRewarded + 50_000_000n * HBAR,
      targetFillBps: 1_146n,
      realisedToRate: R_20792,
      toRateSource: "provisional",
      toRateError: -4n,
      // Staying put on node 20 (930.66M HBAR): floor(4971 × 450M / 930.66M)
      realisedFromRate: 2_403n,
      fromRateSource: "provisional",
      realisedGainDay: 50_000_000n * (4_971n - 2_403n),
      realisedForfeit: 50_000_000n * 2_403n,
    });
    expect(removed).toMatchObject({
      outcome: "ok",
      realisedToRate: R_20792,
      realisedFromRate: 0n,
      fromRateSource: "removed",
      predictedGainDay: 1_074_882n * 4_967n,
      realisedGainDay: 1_074_882n * R_20792,
      realisedForfeit: 0n,
    });
    expect(d.realisedGainDay).toBe(50_000_000n * 2_568n + 1_074_882n * R_20792);
  });

  it("third-party flows overnight: buffer, over-cap and removed targets are breaches", () => {
    const max = 450_000_000n * HBAR;
    // Node 49 is pushed to 361.6M before our 50M: 91.5% full, past the 90% line but under the cap
    const buffer = checkShadowPeriod({
      period: PD,
      proposals: rows,
      prediction: s0,
      next: nextOf(s0, R_20792, { 49: node(s0, 49).stakeRewarded + 360_000_000n * HBAR, 43: max }),
    });
    expect(buffer.checks.map((c) => [c.accountId, c.outcome, c.targetFillBps, c.realisedToRate])).toEqual([
      [CROWDED, "buffer", 9_146n, R_20792],
      // Node 43 at exactly max_stake plus the 1.07M move: over the cap, the rate drops
      [REMOVED, "over-cap", 10_023n, (R_20792 * max) / (max + 107_488_200_000_000n)],
    ]);
    expect(buffer).toMatchObject({
      breaches: 2,
      breachRatePct: "100.00",
      byOutcome: { ok: 0, buffer: 1, "over-cap": 1, removed: 0 },
      // Only the target that stayed under its cap is eligible for criterion 2
      criterion2: { eligible: 1, matched: 1 },
      maxAbsToRateError: 4_967n - 4_959n,
    });

    const gone = checkShadowPeriod({ period: PD, proposals: rows, next: nextOf(s0, R_20792, { 43: null }) });
    expect(gone.checks[1]).toMatchObject({
      outcome: "removed",
      targetStake: undefined,
      targetFillBps: undefined,
      realisedToRate: 0n,
      toRateSource: "removed",
      toRateError: 4_967n,
    });
    // Without snapshot pd the allocator's R is unknown: nothing can count for criterion 2
    expect(gone.criterion2).toEqual({ eligible: 1, matched: 0 });
    expect(gone.predictionRate).toBeUndefined();
  });

  it("with snapshot pd + 2 the rates are final and the published reward_rate_start is used where nothing is overlaid", () => {
    const next = nextOf(s0, R_20792);
    const after = nextOf(next, 4_975n);
    const shadow = checkShadowPeriod({ period: PD, proposals: rows, prediction: s0, next, after });
    expect(shadow).toMatchObject({
      final: true,
      realisedRate: 4_975n,
      criterion2: { eligible: 2, matched: 2 },
    });
    // Overlaid nodes are recomputed with R of pd + 1; the published rate is still reported
    expect(shadow.checks[0]).toMatchObject({
      toRateSource: "simulated",
      realisedToRate: 4_975n,
      publishedToRate: 4_975n,
    });

    // Actual mode: the removed client's move was executed (its stake is in node 43's real numbers),
    // the crowded client never signed.
    const executed = rows.map((r) => (r.accountId === REMOVED ? { ...r, state: "executed" as const } : r));
    const next2 = nextOf(s0, R_20792, { 43: node(s0, 43).stakeRewarded + 107_488_200_000_000n });
    const after2 = nextOf(next2, 4_975n);
    const actual = checkShadowPeriod({
      period: PD,
      proposals: executed,
      prediction: s0,
      next: next2,
      after: after2,
      mode: "actual",
    });
    const [crowded, removed] = actual.checks;
    expect(removed).toMatchObject({
      moved: true,
      targetStake: node(next2, 43).stakeRewarded,
      toRateSource: "published",
      realisedToRate: node(after2, 43).rewardRateStart,
    });
    // Not moved: scored as the move it would have been, and staying put is the published node-20 rate
    expect(crowded).toMatchObject({
      moved: false,
      targetStake: node(next2, 49).stakeRewarded + 50_000_000n * HBAR,
      toRateSource: "simulated",
      fromRateSource: "published",
      realisedFromRate: node(after2, 20).rewardRateStart,
    });
  });

  it("refuses snapshots of the wrong periods", () => {
    expect(() => checkShadowPeriod({ period: PD, proposals: rows, next: s0 })).toThrow(RangeError);
    const next = nextOf(s0, R_20792);
    expect(() => checkShadowPeriod({ period: PD, proposals: rows, next, after: next })).toThrow(RangeError);
  });
});

describe("runShadowCheck", () => {
  it("rolls up ≥ 14 consecutive days and reports gaps", async () => {
    const snaps = [s0];
    for (let i = 0; i < 15; i++) snaps.push(nextOf(snaps.at(-1) ?? s0, R_20792));
    // Each day's proposals come from the allocator run on that day's snapshot
    const all = Array.from({ length: 14 }, (_, i) => proposalsFor(snaps[i] ?? s0, PD + i)).flat();
    const source = async (from: number, to: number) => all.filter((r) => r.pd >= from && r.pd <= to);

    const full = await runShadowCheck(
      { snapshots: memorySnapshots(snaps), proposals: source },
      { from: PD, to: PD + 13 },
    );
    expect(full).toMatchObject({
      kind: "restaker.shadow-check",
      from: PD,
      to: PD + 13,
      daysChecked: 14,
      daysFinal: 14,
      longestRun: 14,
      missing: [],
      proposals: 28,
      breaches: 0,
    });
    // From the second day on, R stayed 4971: predicted equals realised exactly
    expect(full.days[0]?.exactMatches).toBe(0);
    expect(full.days[1]).toMatchObject({ exactMatches: 2, meanToRateError: "0.00" });
    expect(full.exactMatches).toBe(26);
    expect(full.criterion2).toEqual({ eligible: 28, matched: 28 });

    // Without snapshot 20800: 20799 cannot be scored, 20798 stays provisional
    const gap = await runShadowCheck(
      { snapshots: memorySnapshots(snaps.filter((s) => s.period !== 20_800)), proposals: source },
      { from: PD, to: PD + 13 },
    );
    expect(gap).toMatchObject({ daysChecked: 13, daysFinal: 12, longestRun: 7, proposals: 26 });
    expect(gap.missing).toEqual([{ period: 20_799, reason: "snapshot 20800 is not archived" }]);
    expect(gap.days.find((d) => d.period === 20_800)?.predictionRate).toBeUndefined();
  });

  it("reads the archive: defaults to the newest scorable period, writes JSON and a text summary", async () => {
    // Period 20793 from real texts: the real /network/stake, and 20792's node pages moved one period on,
    // with node 49 pushed to 380M HBAR by an overnight flow.
    const shift = (t: string) =>
      t
        .replaceAll("1796515200.000000000", "1796601600.000000000")
        .replaceAll("1796428800.000000000", "1796515200.000000000");
    const pages = [fx("network-nodes-1.json"), fx("network-nodes-2.json")].map(shift);
    pages[1] =
      pages[1]?.replace('"stake_rewarded":159897300000000', '"stake_rewarded":38000000000000000') ?? "";
    const file = (name: string, text: string): ArchivedFile => ({
      name,
      url: `https://mirror.test/${name}`,
      source: "test",
      fetchedAt: "2026-12-06T00:05:00.000Z",
      sha256: sha256Hex(text),
      text,
    });
    const files = [
      file("network-stake.json", STAKE_20793),
      file("network-nodes-1.json", pages[0] ?? ""),
      file("network-nodes-2.json", pages[1]),
    ];
    archive.writeSnapshot(PD + 1, snapshotDigest(files), files);

    const out = join(dir, "reports", "shadow.json");
    const r = await runShadowCheck(
      { snapshots: archiveSnapshots(archive), proposals: async () => rows },
      { out },
    );
    expect(r).toMatchObject({ from: PD, to: PD, daysChecked: 1, daysFinal: 0, breaches: 1 });
    expect(r.days[0]?.checks[0]).toMatchObject({ outcome: "buffer", targetFillBps: 9_555n });

    const json = JSON.parse(readFileSync(out, "utf8")) as {
      breaches: number;
      days: { checks: { targetStake: string }[] }[];
    };
    expect(json.breaches).toBe(1);
    expect(json.days[0]?.checks[0]?.targetStake).toBe("43000000000000000");

    const text = formatShadowReport(r);
    expect(text).toContain("proposals 2, buffer breaches 1 (50.00%)");
    expect(text).toContain(`buffer: ${PD}:${CROWDED} 20 → 49 (50000000 HBAR), fill 95.55%`);
    expect(text).toContain("20792: 2 proposal(s), 1 breach(es), R 4967 → 4971 (provisional)");
  });

  it("refuses bad ranges and an empty archive", async () => {
    const deps = { snapshots: archiveSnapshots(archive), proposals: async () => rows };
    await expect(runShadowCheck(deps, { from: PD })).rejects.toThrow(ShadowCheckError);
    await expect(runShadowCheck(deps, { from: PD + 1, to: PD })).rejects.toThrow(ShadowCheckError);
    const empty = { snapshots: memorySnapshots([]), proposals: async () => [] };
    await expect(runShadowCheck(empty)).rejects.toThrow("the archive is empty");
    // Only pd itself is archived: nothing to score yet
    expect(await runShadowCheck(deps, { period: PD })).toMatchObject({
      daysChecked: 0,
      missing: [{ period: PD, reason: "snapshot 20793 is not archived" }],
    });
  });
});

const ownerUrl = process.env["TEST_MIGRATION_DATABASE_URL"];
const appUrl = process.env["TEST_DATABASE_URL"];

describe.skipIf(!ownerUrl || !appUrl)("runShadowCheck with Postgres proposals (live database)", () => {
  let conn: ReturnType<typeof createDb>;
  // Test-only account IDs standing in for the two clients
  const IDS = { [REMOVED]: "0.0.999300102", [CROWDED]: "0.0.999300103" } as Record<string, string>;
  const mine = Object.values(IDS);
  const clean = async () => {
    await conn.db.delete(proposalsTable).where(inArray(proposalsTable.accountId, mine));
    await conn.db.delete(clients).where(inArray(clients.accountId, mine));
  };
  beforeAll(async () => {
    await migrateDatabase(ownerUrl ?? "");
    conn = createDb(appUrl ?? "");
    await clean();
  });
  afterAll(async () => {
    await clean();
    await conn.close();
  });

  it("scores stored proposals, executed or not", async () => {
    await conn.db
      .insert(clients)
      .values(mine.map((accountId) => ({ accountId, walletKind: "manual" as const })));
    await conn.db.insert(proposalsTable).values(
      rows.map((r) => {
        const accountId = IDS[r.accountId] ?? "";
        return {
          ...r,
          id: `${PD}:${accountId}`,
          accountId,
          state: r.accountId === REMOVED ? ("executed" as const) : ("expired" as const),
          algo: "wf-v1",
          snapshotSha: archive.manifest(PD).sha256,
          expiresAt: new Date("2026-12-05T23:45:00Z"),
        };
      }),
    );
    const fromDb = dbShadowProposals(conn.db);
    const r = await runShadowCheck(
      {
        snapshots: memorySnapshots([s0, nextOf(s0, R_20792)]),
        // Other suites may hold proposals for the same period
        proposals: async (f, t) => (await fromDb(f, t)).filter((p) => mine.includes(p.accountId)),
      },
      { period: PD },
    );
    expect(r).toMatchObject({ proposals: 2, breaches: 0, criterion2: { eligible: 2, matched: 2 } });
    expect(r.days[0]?.checks.map((c) => [c.accountId, c.state, c.moved, c.toNode])).toEqual([
      ["0.0.999300102", "executed", true, 43],
      ["0.0.999300103", "expired", true, 49],
    ]);
  });
});
