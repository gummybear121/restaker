import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseMirrorJson, periodStartSeconds } from "@restaker/core";
import { Mirror } from "@restaker/hedera";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { replayRecorded } from "../../test/replay-recorded.ts";
import {
  type BackfillWriter,
  type CandidateSource,
  type CombinedRates,
  fileBackfillWriter,
  type NodeBackfill,
  type OracleCandidate,
  pacedFetch,
  parseBackfillRatesArgs,
  RateBackfillError,
  type RateBackfillDeps,
  runRateBackfill,
} from "./rate-backfill.ts";

const NOW = new Date("2026-12-06T12:00:00Z"); // period 20793
const TO = 20793;
const DAYS = 10;
const FROM = TO - DAYS; // rates for 20783..20792
const HBAR = 100_000_000n;

/** A synthetic oracle account: constant balance, paid at 01:00 UTC in each period of `paidIn`. */
interface FakeAccount {
  node: number | null;
  hbar: bigint;
  paidIn: number[];
  rate: (period: number) => bigint;
  /** Node at 00:00 UTC of a period, from the account's history; default `node` (today's). */
  nodeAt?: (period: number) => number | null;
}

const range = (a: number, b: number) => Array.from({ length: b - a + 1 }, (_, i) => a + i);
const ts = (period: number) => `${periodStartSeconds(period) + 3600}.000000000`;
const json = (v: unknown) =>
  new Response(
    JSON.stringify(v, (_k, x: unknown) => (typeof x === "bigint" ? Number(x) : x)),
    {
      status: 200,
      headers: { "content-type": "application/json" },
    },
  );

/** A mirror over synthetic accounts, speaking the endpoints runRateOracle reads. */
function fakeMirror(accounts: Record<string, FakeAccount>) {
  const log: string[] = [];
  const fetchFake: typeof fetch = async (input) => {
    const u = new URL(String(input));
    log.push(`${u.pathname}${u.search}`);
    const q = u.searchParams;
    const notFound = new Response('{"_status":{"messages":[{"message":"Not found"}]}}', { status: 404 });
    let m = /^\/api\/v1\/accounts\/([\d.]+)$/.exec(u.pathname);
    if (m?.[1]) {
      const a = accounts[m[1]];
      if (!a) return notFound;
      const at = q.get("timestamp");
      if (at === null) {
        return json({
          account: m[1],
          balance: { balance: a.hbar * HBAR, timestamp: ts(TO) },
          deleted: false,
          decline_reward: false,
          pending_reward: 0,
          staked_node_id: a.node,
          staked_account_id: null,
          stake_period_start: null,
        });
      }
      // History at 00:00 UTC of period P: last rewarded in L < P means stake_period_start = L − 1.
      const period = Number(/^lte:(\d+)\.0{9}$/.exec(at)?.[1]) / 86_400;
      const last = Math.max(...a.paidIn.filter((p) => p < period));
      return json({
        account: m[1],
        balance: { balance: a.hbar * HBAR + 12_345n, timestamp: ts(period - 1) },
        deleted: false,
        decline_reward: false,
        pending_reward: 0,
        staked_node_id: a.nodeAt?.(period) ?? a.node,
        staked_account_id: null,
        stake_period_start: Number.isFinite(last) ? `${periodStartSeconds(last - 1)}.000000000` : null,
      });
    }
    m = /^\/api\/v1\/accounts\/([\d.]+)\/rewards$/.exec(u.pathname);
    if (m?.[1]) {
      const id = m[1];
      const a = accounts[id];
      if (!a) return notFound;
      const gte = Number((q.get("timestamp") ?? "gte:0").slice(4));
      const rewards = a.paidIn
        .filter((p) => periodStartSeconds(p) >= gte)
        .map((p) => ({ account_id: id, amount: a.hbar * a.rate(p - 1), timestamp: ts(p) }));
      return json({ rewards, links: { next: null } });
    }
    return notFound;
  };
  const mirror = new Mirror([{ name: "fake", baseUrl: "https://mirror.test" }], {
    fetch: fetchFake,
    retry: { sleep: async () => undefined },
  });
  return { mirror, log };
}

/** Candidates per node, in the given (best-first) order. */
function candidateSource(
  byNode: Record<number, string[]>,
  opts: { scanId?: bigint | undefined; failFor?: number } = {},
): CandidateSource & { asked: { nodeId: number; limit: number }[] } {
  const asked: { nodeId: number; limit: number }[] = [];
  return {
    asked,
    latestScanId: async () => ("scanId" in opts ? opts.scanId : 1796500000n),
    candidates: async (_scan, nodeId, limit): Promise<OracleCandidate[]> => {
      asked.push({ nodeId, limit });
      if (nodeId === opts.failFor) throw new Error(`database fell over for node ${nodeId}`);
      return (byNode[nodeId] ?? []).map((accountId, i) => ({ accountId, balance: 10n ** 15n - BigInt(i) }));
    },
  };
}

function memoryWriter(): BackfillWriter & { nodes: Map<number, NodeBackfill>; combined?: CombinedRates } {
  const w: BackfillWriter & { nodes: Map<number, NodeBackfill>; combined?: CombinedRates } = {
    nodes: new Map(),
    read: (id) => w.nodes.get(id),
    writeNode: (r) => {
      w.nodes.set(r.nodeId, r);
      return `mem:node-${r.nodeId}`;
    },
    writeCombined: (c) => {
      w.combined = c;
      return "mem:rates.json";
    },
  };
  return w;
}

const flat = (r: bigint) => () => r;
const sleeps: number[] = [];
const sleep = async (ms: number) => {
  sleeps.push(ms);
};
beforeEach(() => {
  sleeps.length = 0;
});

function deps(
  accounts: Record<string, FakeAccount>,
  candidates: CandidateSource,
  writer: BackfillWriter = memoryWriter(),
): RateBackfillDeps & { log: string[] } {
  const { mirror, log } = fakeMirror(accounts);
  return { mirror, candidates, writer, defaultNodes: () => [], now: () => NOW, sleep, log };
}

describe("runRateBackfill", () => {
  it("tries candidates best first, asks for maxCandidatesPerNode, and stops once coverage is met", async () => {
    const accounts = {
      "0.0.101": { node: 1, hbar: 1_000_000n, paidIn: range(FROM, TO), rate: flat(2400n) },
      "0.0.102": { node: 1, hbar: 500_000n, paidIn: range(FROM, TO), rate: flat(2400n) },
    };
    const src = candidateSource({ 1: ["0.0.101", "0.0.102"] });
    const d = deps(accounts, src);
    const r = await runRateBackfill(d, { days: DAYS, nodes: [1], maxCandidatesPerNode: 3 });
    expect(src.asked).toEqual([{ nodeId: 1, limit: 3 }]);
    const n = r.nodes[0];
    expect(n).toMatchObject({ nodeId: 1, status: "ok", coverage: 1, gaps: [], conflicts: [] });
    expect(n?.candidates.map((c) => c.accountId)).toEqual(["0.0.101"]);
    expect(d.log.some((p) => p.includes("0.0.102"))).toBe(false);
    expect(n?.observations.map((o) => o.period)).toEqual(range(FROM, TO - 1));
    expect(r).toMatchObject({ fromPeriod: FROM, toPeriod: TO, scanId: 1796500000n });
  });

  it("merges coverage across two candidates when the first falls short", async () => {
    const accounts = {
      // Pays 20783..20787 only (5 rates), then stops claiming
      "0.0.201": { node: 2, hbar: 2_000_000n, paidIn: range(FROM, FROM + 5), rate: flat(2401n) },
      // Pays from 20788 (5 rates: 20788..20792)
      "0.0.202": { node: 2, hbar: 1_000_000n, paidIn: range(FROM + 5, TO), rate: flat(2401n) },
      "0.0.203": { node: 2, hbar: 900_000n, paidIn: range(FROM, TO), rate: flat(2401n) },
    };
    const r = await runRateBackfill(
      deps(accounts, candidateSource({ 2: ["0.0.201", "0.0.202", "0.0.203"] })),
      {
        days: DAYS,
        nodes: [2],
      },
    );
    const n = r.nodes[0];
    expect(n?.status).toBe("ok");
    expect(n?.coverage).toBe(1);
    expect(n?.candidates.map((c) => [c.accountId, c.outcome, c.added])).toEqual([
      ["0.0.201", "used", 5],
      ["0.0.202", "used", 5],
    ]);
    expect(n?.observations.map((o) => [o.period, o.accountId])).toEqual([
      ...range(FROM, FROM + 4).map((p) => [p, "0.0.201"]),
      ...range(FROM + 5, TO - 1).map((p) => [p, "0.0.202"]),
    ]);
    expect(r.combined.rates[String(FROM + 7)]?.["2"]).toMatchObject({ rate: 2401n, accountId: "0.0.202" });
  });

  it("records a conflict and gives the period no rate, even from a later candidate", async () => {
    const accounts = {
      "0.0.301": { node: 3, hbar: 1_000_000n, paidIn: range(FROM, FROM + 5), rate: flat(2400n) },
      "0.0.302": {
        node: 3,
        hbar: 1_000_000n,
        paidIn: range(FROM + 2, TO),
        rate: (p: number) => (p === FROM + 3 ? 2399n : 2400n),
      },
      // Agrees with 0.0.301 on FROM + 3, but a conflicted period stays empty
      "0.0.303": { node: 3, hbar: 1_000_000n, paidIn: range(FROM, TO), rate: flat(2400n) },
    };
    const r = await runRateBackfill(
      deps(accounts, candidateSource({ 3: ["0.0.301", "0.0.302", "0.0.303"] })),
      { days: DAYS, nodes: [3], minCoverage: 1 },
    );
    const n = r.nodes[0];
    expect(n?.conflicts).toEqual([
      {
        period: FROM + 3,
        first: { accountId: "0.0.301", rate: 2400n },
        other: { accountId: "0.0.302", rate: 2399n },
      },
    ]);
    expect(n?.observations.find((o) => o.period === FROM + 3)).toBeUndefined();
    expect(n?.gaps).toEqual([FROM + 3]);
    // The overlapping periods that agree are confirmations
    expect(n?.observations.find((o) => o.period === FROM + 2)?.confirmedBy).toEqual(["0.0.302", "0.0.303"]);
    expect(r.combined.rates[String(FROM + 3)]?.["3"]).toBeUndefined();
    expect(r.combined.summary.conflicts).toBe(1);
  });

  it("does not stop when one node fails, and moves past a broken or moved candidate", async () => {
    const accounts = {
      "0.0.402": { node: 9, hbar: 1_000_000n, paidIn: range(FROM, TO), rate: flat(1000n) }, // moved to 9
      "0.0.403": { node: 4, hbar: 1_000_000n, paidIn: range(FROM, TO), rate: flat(2402n) },
      "0.0.501": { node: 5, hbar: 1_000_000n, paidIn: range(FROM, TO), rate: flat(2403n) },
    };
    const src = candidateSource({ 4: ["0.0.401", "0.0.402", "0.0.403"], 5: ["0.0.501"] }, { failFor: 6 });
    const writer = memoryWriter();
    const r = await runRateBackfill(deps(accounts, src, writer), { days: DAYS, nodes: [6, 5, 4] });
    expect(r.nodes.map((n) => [n.nodeId, n.status])).toEqual([
      [4, "ok"],
      [5, "ok"],
      [6, "failed"],
    ]);
    const n4 = r.nodes[0];
    expect(n4?.candidates.map((c) => [c.accountId, c.outcome])).toEqual([
      ["0.0.401", "error"], // not on the mirror
      ["0.0.402", "moved"],
      ["0.0.403", "used"],
    ]);
    expect(n4?.observations.every((o) => o.rate === 2402n)).toBe(true);
    expect(r.nodes[2]?.error).toContain("database fell over");
    expect([...writer.nodes.keys()].sort()).toEqual([4, 5, 6]);
    expect(writer.combined?.summary).toMatchObject({ nodes: 3, ok: 2, failed: 1 });
  });

  it("reports gaps and a short status when candidates run out", async () => {
    const accounts = {
      "0.0.701": { node: 7, hbar: 1_000_000n, paidIn: range(FROM + 4, TO), rate: flat(2400n) },
    };
    const r = await runRateBackfill(deps(accounts, candidateSource({ 7: ["0.0.701"], 8: [] })), {
      days: DAYS,
      nodes: [7, 8],
    });
    expect(r.nodes[0]).toMatchObject({ status: "short", coverage: 0.6, gaps: range(FROM, FROM + 3) });
    expect(r.nodes[1]).toMatchObject({ status: "short", coverage: 0, candidates: [] });
  });

  it("uses a candidate only for days its history shows it on the node, not by today's node", async () => {
    const accounts = {
      // On node 1 until it moved to node 8 during FROM + 2: FROM + 2 still starts on node 1
      "0.0.801": {
        node: 8,
        hbar: 1_000_000n,
        paidIn: range(FROM, TO),
        rate: flat(2400n),
        nodeAt: (p: number) => (p <= FROM + 2 ? 1 : 8),
      },
    };
    const r = await runRateBackfill(deps(accounts, candidateSource({ 8: ["0.0.801"] })), {
      days: DAYS,
      nodes: [8],
    });
    const n = r.nodes[0];
    expect(n?.observations.map((o) => o.period)).toEqual(range(FROM + 3, TO - 1));
    expect(n?.candidates[0]?.rejections.map((x) => [x.period, x.reason])).toEqual([
      [FROM, `staked to node 1 at the start of period ${FROM}, not node 8`],
      [FROM + 1, `staked to node 1 at the start of period ${FROM + 1}, not node 8`],
      [FROM + 2, `staked to node 1 at the start of period ${FROM + 2}, not node 8`],
    ]);
  });

  it("fails clearly when no crawl is stored", async () => {
    await expect(
      runRateBackfill(deps({}, candidateSource({}, { scanId: undefined })), { days: DAYS, nodes: [1] }),
    ).rejects.toThrow(RateBackfillError);
    await expect(
      runRateBackfill(deps({}, candidateSource({}, { scanId: undefined })), { days: DAYS, nodes: [1] }),
    ).rejects.toThrow(/no stored account crawl/);
  });

  it("defaults to every node the caller lists from the archive", async () => {
    const d = deps({}, candidateSource({}));
    d.defaultNodes = () => [12, 3, 3];
    const r = await runRateBackfill(d, { days: DAYS });
    expect(r.nodes.map((n) => n.nodeId)).toEqual([3, 12]);
  });

  it("paces: sleeps pauseMs after each balance read and between candidates", async () => {
    const accounts = {
      "0.0.901": { node: 1, hbar: 1_000_000n, paidIn: range(FROM, FROM + 3), rate: flat(2400n) },
      "0.0.902": { node: 1, hbar: 1_000_000n, paidIn: range(FROM + 3, TO), rate: flat(2400n) },
    };
    await runRateBackfill(deps(accounts, candidateSource({ 1: ["0.0.901", "0.0.902"] })), {
      days: DAYS,
      nodes: [1],
      pauseMs: 137,
    });
    // History at the start of FROM..FROM+3 (4 reads) + 1 gap between candidates + FROM+3..TO (8 reads)
    expect(sleeps).toEqual(Array.from({ length: 13 }, () => 137));
  });
});

describe("resume with the file writer", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "restaker-backfill-"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const accounts = {
    "0.0.101": { node: 1, hbar: 1_000_000n, paidIn: range(FROM, TO), rate: flat(2400n) },
    "0.0.201": { node: 2, hbar: 3_000_000n, paidIn: range(FROM, TO), rate: flat(2401n) },
  };

  it("skips nodes already written for the same range and retries failed ones", async () => {
    const first = deps(accounts, candidateSource({ 1: ["0.0.101"], 2: ["0.0.201"] }, { failFor: 2 }));
    first.writer = fileBackfillWriter(dir);
    const r1 = await runRateBackfill(first, { days: DAYS, nodes: [1, 2] });
    expect(r1.nodes.map((n) => n.status)).toEqual(["ok", "failed"]);
    expect(readdirSync(dir).sort()).toEqual(["node-1.json", "node-2.json", "rates.json"]);

    const second = deps(accounts, candidateSource({ 1: ["0.0.101"], 2: ["0.0.201"] }));
    second.writer = fileBackfillWriter(dir);
    const r2 = await runRateBackfill(second, { days: DAYS, nodes: [1, 2], resume: true });
    expect(r2.resumed).toEqual([1]);
    expect(second.log.some((p) => p.includes("0.0.101"))).toBe(false);
    expect(r2.nodes.map((n) => n.status)).toEqual(["ok", "ok"]);
    // The resumed node reads back losslessly
    expect(r2.nodes[0]).toEqual(r1.nodes[0]);

    const rates = parseMirrorJson(readFileSync(join(dir, "rates.json"), "utf8")) as {
      rates: Record<string, Record<string, { rate: bigint; accountId: string }>>;
      summary: { resumed: bigint; ok: bigint };
    };
    expect(rates.rates[String(FROM)]).toMatchObject({
      "1": { rate: 2400n, accountId: "0.0.101" },
      "2": { rate: 2401n, accountId: "0.0.201" },
    });
    expect(rates.summary).toMatchObject({ resumed: 1n, ok: 2n });
  });

  it("reruns a written node when the period range differs", async () => {
    const first = deps(accounts, candidateSource({ 1: ["0.0.101"] }));
    first.writer = fileBackfillWriter(dir);
    await runRateBackfill(first, { days: DAYS, nodes: [1] });
    const second = deps(accounts, candidateSource({ 1: ["0.0.101"] }));
    second.writer = fileBackfillWriter(dir);
    const r = await runRateBackfill(second, { days: DAYS - 2, nodes: [1], resume: true });
    expect(r.resumed).toEqual([]);
    expect(r.nodes[0]?.days).toBe(DAYS - 2);
  });
});

describe("on recorded mainnet responses", () => {
  it("rebuilds node 20 from 0.0.10928850 and counts every HTTP call", async () => {
    const dir = join(import.meta.dirname, "..", "..", "test", "fixtures", "rate-oracle", "0.0.10928850");
    const replay = replayRecorded(dir);
    const paced = pacedFetch(replay.fetch, { minIntervalMs: 0 });
    const mirror = new Mirror([{ name: "replay", baseUrl: "https://mainnet-public.mirrornode.hedera.com" }], {
      fetch: paced.fetch,
      retry: { sleep: async () => undefined },
    });
    const r = await runRateBackfill(
      {
        mirror,
        candidates: candidateSource({ 20: ["0.0.10928850"] }),
        writer: memoryWriter(),
        defaultNodes: () => [20],
        now: () => new Date("2026-12-05T21:38:30.982Z"),
        sleep,
        requestCount: paced.requests,
      },
      { days: 6 },
    );
    expect(r.nodes[0]?.observations.map((o) => [o.period, o.rate])).toEqual([
      [20786, 2404n],
      [20787, 2400n],
      [20788, 2403n],
      [20789, 2403n],
      [20790, 2400n],
      [20791, 2401n],
    ]);
    expect(r).toMatchObject({ requests: 9 });
    expect(paced.requests()).toBe(9);
  });

  it("node 4, 20460..20699: the 17 conflicts of the 2026-12-06 run are gone, from the same two accounts", async () => {
    // Recorded 2026-12-06. 0.0.1892873 was on node 1 until 2026-08-31; the old rule read it as node 4.
    const base = join(import.meta.dirname, "..", "..", "test", "fixtures", "rate-oracle", "node-4-to-20700");
    const replay = replayRecorded([join(base, "0.0.10060577"), join(base, "0.0.1892873")]);
    const mirror = new Mirror([{ name: "replay", baseUrl: "https://mainnet-public.mirrornode.hedera.com" }], {
      fetch: replay.fetch,
      retry: { sleep: async () => undefined },
    });
    const r = await runRateBackfill(
      {
        mirror,
        candidates: candidateSource({ 4: ["0.0.10060577", "0.0.1892873"] }),
        writer: memoryWriter(),
        defaultNodes: () => [4],
        now: () => new Date("2026-09-04T00:00:00Z"),
        sleep,
      },
      { days: 240 },
    );
    const n = r.nodes[0];
    expect(n?.conflicts).toEqual([]);
    expect(n?.candidates.map((c) => [c.accountId, c.outcome, c.observations, c.added])).toEqual([
      ["0.0.10060577", "used", 17, 17],
      ["0.0.1892873", "used", 1, 1],
    ]);
    // Conflict days: 0.0.10060577's rate where it has one (20670: 5292, not node 1's 4878 via 0.0.1892873);
    // none where only 0.0.1892873 was paid (20693: its 4904 is node 1's).
    const rate = (p: number) => n?.observations.find((o) => o.period === p)?.rate;
    expect([20670, 20675, 20693].map(rate)).toEqual([5292n, 5311n, undefined]);
    expect(rate(20698)).toBe(5225n);
    // 20464: neither account was on node 4 that day, so node 4 has no rate from them.
    expect(rate(20464)).toBeUndefined();
  });
});

describe("pacedFetch", () => {
  it("spaces call starts at least minIntervalMs apart", async () => {
    let clock = 1_000;
    const waits: number[] = [];
    const starts: number[] = [];
    const p = pacedFetch(
      async () => {
        starts.push(clock);
        clock += 30; // each call takes 30 ms
        return new Response("{}");
      },
      {
        minIntervalMs: 100,
        now: () => clock,
        sleep: async (ms) => {
          waits.push(ms);
          clock += ms;
        },
      },
    );
    for (let i = 0; i < 4; i++) await p.fetch("https://mirror.test/api/v1/x");
    expect(starts).toEqual([1_000, 1_100, 1_200, 1_300]);
    expect(waits).toEqual([70, 70, 70]);
    expect(p.requests()).toBe(4);
  });
});

describe("parseBackfillRatesArgs", () => {
  it("defaults to 365 days, every node and 0.8 coverage", () => {
    expect(parseBackfillRatesArgs([])).toEqual({
      ok: true,
      args: {
        days: 365,
        nodes: undefined,
        out: undefined,
        resume: false,
        minCoverage: 0.8,
        maxCandidates: undefined,
      },
    });
  });

  it("reads every flag", () => {
    expect(
      parseBackfillRatesArgs([
        "--days",
        "3",
        "--nodes",
        "5,3,4,3",
        "--out",
        "/tmp/x",
        "--resume",
        "--min-coverage",
        "0.5",
        "--max-candidates",
        "12",
      ]),
    ).toEqual({
      ok: true,
      args: { days: 3, nodes: [3, 4, 5], out: "/tmp/x", resume: true, minCoverage: 0.5, maxCandidates: 12 },
    });
  });

  it.each([
    [["--days", "0"]],
    [["--days", "1.5"]],
    [["--days", "401"]],
    [["--nodes", "3,x"]],
    [["--nodes", ""]],
    [["--min-coverage", "0"]],
    [["--min-coverage", "1.2"]],
    [["--max-candidates", "0"]],
    [["--max-candidates", "2.5"]],
    [["--bogus"]],
    [["extra"]],
  ])("rejects %j", (args) => {
    expect(parseBackfillRatesArgs(args).ok).toBe(false);
  });
});
