import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { parseMirrorJson, periodOf, stringifyMirrorJson } from "@restaker/core";
import type { Db } from "@restaker/db";
import { latestScanId, oracleCandidates } from "@restaker/db";
import type { Mirror } from "@restaker/hedera";
import { z } from "zod";
import type { FileArchive } from "../archive/file-archive.ts";
import { loadArchivedSnapshot } from "../jobs/report.ts";
import { runRateOracle } from "./rate-oracle.ts";

/**
 * All-node rate back-fill (build plan Phase 1 task D4 by the V13 fallback). The public mirror cannot
 * serve past node snapshots (/network/stake and /network/nodes ignore `timestamp`), so each node's
 * past reward_rate_start is rebuilt with the rate oracle: one daily claimer's single-period payout ÷
 * its whole-HBAR stake. The output seeds the back-test harness (Phase 2 task B2).
 *
 * Candidate rule (deterministic for a given stored crawl): the newest stored whole crawl's accounts
 * with staked_node_id = the node (node-staked only; account-staked ones are skipped) and
 * decline_reward = false, largest balance first, ties by account ID. Large accounts claim more often
 * and their whole-HBAR rounding error is smaller. Candidates are run in that order until the node's
 * coverage reaches minCoverage or maxCandidatesPerNode candidates are spent. An account that is now
 * staked elsewhere is skipped. Being on the node today proves nothing about the past, so the runner
 * checks the account's history at both ends of every period it uses (core oracleObservations). When two
 * candidates still disagree on a period, the period is dropped (ADR-0013) and the disagreement reported.
 *
 * Requests are serial. Pacing to ≤ 10 RPS is done by pacedFetch under the mirror (every HTTP call,
 * retries included) plus an optional pause between balance reads and between candidates.
 */

export const DEFAULT_BACKFILL_DAYS = 365;
export const DEFAULT_MIN_COVERAGE = 0.8;
export const DEFAULT_MAX_CANDIDATES = 5;
export const DEFAULT_PAUSE_MS = 100;
/** ≤ 10 RPS on the public mirror for this run (V13 b measured the budget at ≤ 40). */
export const BACKFILL_MIN_INTERVAL_MS = 100;
/**
 * Method tag in every node file and rates.json. v2 reads the node from the account's history per
 * period; v1 files (2026-12-06 run) trusted the current node and are never resumed.
 */
export const RATE_ORACLE_METHOD = "rate-oracle-v2";

export class RateBackfillError extends Error {
  override name = "RateBackfillError";
}

// ── Pacing ─────────────────────────────────────────────────────────────────

export interface PacedFetch {
  fetch: typeof fetch;
  /** HTTP calls made through it, retries included. */
  requests(): number;
}

/** Wraps fetch so calls start at least minIntervalMs apart, even if callers overlap. */
export function pacedFetch(
  inner: typeof fetch,
  opts: { minIntervalMs: number; now?: () => number; sleep?: (ms: number) => Promise<void> },
): PacedFetch {
  const now = opts.now ?? Date.now;
  const sleep = opts.sleep ?? sleepMs;
  let last = -Infinity;
  let count = 0;
  let gate: Promise<void> = Promise.resolve();
  const paced: typeof fetch = async (input, init) => {
    const turn = gate.then(async () => {
      const wait = last + opts.minIntervalMs - now();
      if (wait > 0) await sleep(wait);
      last = now();
      count++;
    });
    gate = turn.catch(() => undefined);
    await turn;
    return inner(input, init);
  };
  return { fetch: paced, requests: () => count };
}

const sleepMs = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

// ── Result shapes (also the node-file schema, so --resume can read them back) ─

const int = z.union([z.bigint(), z.number().int()]).transform(Number);
const real = z.union([z.bigint(), z.number()]).transform(Number);

const RateObservationSchema = z.object({
  period: int,
  rate: z.bigint(),
  accountId: z.string(),
  stakeHbar: z.bigint(),
  amount: z.bigint(),
  payoutTimestamp: z.string(),
  /** Later candidates that saw the same rate for this period. */
  confirmedBy: z.array(z.string()),
});

const CandidateTriedSchema = z.object({
  accountId: z.string(),
  /** Balance in the stored crawl, tinybar. */
  balance: z.bigint(),
  /** used: observations merged; moved: now staked elsewhere, discarded; error: the run threw. */
  outcome: z.enum(["used", "moved", "error"]),
  stakedNodeId: int.nullable(),
  requests: int,
  payouts: int,
  observations: int,
  /** Periods this candidate added that no earlier candidate had. */
  added: int,
  rejections: z.array(z.object({ period: int, payoutTimestamp: z.string(), reason: z.string() })),
  error: z.string().nullable(),
});

/** Two candidates' rates for one period; the period gets no rate. */
const RateConflictSchema = z.object({
  period: int,
  first: z.object({ accountId: z.string(), rate: z.bigint() }),
  other: z.object({ accountId: z.string(), rate: z.bigint() }),
});

export const NodeBackfillSchema = z.object({
  method: z.literal(RATE_ORACLE_METHOD),
  nodeId: int,
  scanId: z.bigint(),
  days: int,
  /** First period rebuilt; the last is toPeriod − 1 (its payout lands in toPeriod). */
  fromPeriod: int,
  toPeriod: int,
  minCoverage: real,
  /** ok: coverage ≥ minCoverage; short: candidates ran out below it; failed: the node errored. */
  status: z.enum(["ok", "short", "failed"]),
  /** Periods with a rate ÷ days. Conflicting periods have none. */
  coverage: real,
  observations: z.array(RateObservationSchema),
  candidates: z.array(CandidateTriedSchema),
  conflicts: z.array(RateConflictSchema),
  /** Periods in [fromPeriod, toPeriod − 1] with no rate. */
  gaps: z.array(int),
  requests: int,
  error: z.string().nullable(),
  finishedAt: z.string(),
});

export type RateObservation = z.output<typeof RateObservationSchema>;
export type CandidateTried = z.output<typeof CandidateTriedSchema>;
export type RateConflict = z.output<typeof RateConflictSchema>;
export type NodeBackfill = z.output<typeof NodeBackfillSchema>;

export interface CombinedRateEntry {
  rate: bigint;
  accountId: string;
  stakeHbar: bigint;
  payoutTimestamp: string;
  confirmedBy: string[];
}

export interface CombinedRates {
  method: typeof RATE_ORACLE_METHOD;
  generatedAt: string;
  scanId: bigint;
  days: number;
  fromPeriod: number;
  toPeriod: number;
  minCoverage: number;
  summary: {
    nodes: number;
    ok: number;
    short: number;
    failed: number;
    resumed: number;
    /** Mirror requests made by this run (resumed nodes not counted). */
    requests: number;
    rates: number;
    conflicts: number;
    perNode: {
      nodeId: number;
      status: NodeBackfill["status"];
      coverage: number;
      rates: number;
      gaps: number;
      conflicts: number;
      candidatesTried: number;
      requests: number;
      error: string | null;
    }[];
  };
  /** period → node → rate (tinybar per whole HBAR per day), with its source account. */
  rates: Record<string, Record<string, CombinedRateEntry>>;
}

// ── Dependencies ───────────────────────────────────────────────────────────

export interface OracleCandidate {
  accountId: string;
  balance: bigint;
}

/** Where oracle candidates come from: the newest stored whole crawl. */
export interface CandidateSource {
  latestScanId(): Promise<bigint | undefined>;
  /** Best first: node-staked to nodeId, rewards on, largest balance, ties by account ID. */
  candidates(scanId: bigint, nodeId: number, limit: number): Promise<OracleCandidate[]>;
}

export function dbCandidateSource(db: Db): CandidateSource {
  return {
    latestScanId: () => latestScanId(db),
    candidates: (scanId, nodeId, limit) => oracleCandidates(db, scanId, nodeId, limit),
  };
}

export interface BackfillWriter {
  /** The node's earlier result, or undefined if none was written (or it does not parse). */
  read(nodeId: number): NodeBackfill | undefined;
  writeNode(result: NodeBackfill): string;
  writeCombined(combined: CombinedRates): string;
}

/** dir/node-<id>.json per node, dir/rates.json at the end. Each file is written atomically. */
export function fileBackfillWriter(dir: string): BackfillWriter {
  const write = (name: string, value: unknown) => {
    mkdirSync(dir, { recursive: true });
    const path = join(dir, name);
    writeFileSync(`${path}.tmp`, `${stringifyMirrorJson(value)}\n`);
    renameSync(`${path}.tmp`, path);
    return path;
  };
  return {
    read: (nodeId) => {
      const path = join(dir, `node-${nodeId}.json`);
      if (!existsSync(path)) return undefined;
      const r = NodeBackfillSchema.safeParse(parseMirrorJson(readFileSync(path, "utf8")));
      return r.success ? r.data : undefined;
    },
    writeNode: (result) => write(`node-${result.nodeId}.json`, result),
    writeCombined: (combined) => write("rates.json", combined),
  };
}

/** Every node ID in the newest archived snapshot. */
export function archivedNodeIds(archive: FileArchive): number[] {
  const latest = archive.periods().at(-1);
  if (latest === undefined) throw new RateBackfillError("no archived snapshot; run `snapshot` first");
  return loadArchivedSnapshot(archive, latest)
    .nodes.map((n) => n.nodeId)
    .sort((a, b) => a - b);
}

export interface RateBackfillDeps {
  mirror: Mirror;
  candidates: CandidateSource;
  writer: BackfillWriter;
  /** Nodes to run when opts.nodes is not given: every node in the latest archived snapshot. */
  defaultNodes: () => number[];
  now?: () => Date;
  sleep?: (ms: number) => Promise<void>;
  /** HTTP calls so far (pacedFetch.requests); counts retries and failed runs. Else the oracle's count. */
  requestCount?: () => number;
  /** Progress: once per candidate run. */
  onCandidate?: (nodeId: number, c: CandidateTried, coverage: number) => void;
  /** Progress: once per node, after its file is written (or when resumed). */
  onNode?: (r: NodeBackfill, resumed: boolean) => void;
}

export interface RateBackfillOptions {
  days?: number;
  nodes?: readonly number[];
  minCoverage?: number;
  maxCandidatesPerNode?: number;
  /** Pause after each balance read and between candidates. */
  pauseMs?: number;
  /** Skip nodes whose file for the same period range is already written (failed ones are retried). */
  resume?: boolean;
}

export interface RateBackfillResult {
  scanId: bigint;
  days: number;
  fromPeriod: number;
  toPeriod: number;
  nodes: NodeBackfill[];
  resumed: number[];
  /** Mirror requests made by this run. */
  requests: number;
  combined: CombinedRates;
  combinedPath: string;
}

// ── Driver ─────────────────────────────────────────────────────────────────

export async function runRateBackfill(
  deps: RateBackfillDeps,
  opts: RateBackfillOptions = {},
): Promise<RateBackfillResult> {
  const days = opts.days ?? DEFAULT_BACKFILL_DAYS;
  const minCoverage = opts.minCoverage ?? DEFAULT_MIN_COVERAGE;
  const maxCandidates = opts.maxCandidatesPerNode ?? DEFAULT_MAX_CANDIDATES;
  const pauseMs = opts.pauseMs ?? DEFAULT_PAUSE_MS;
  if (!Number.isInteger(days) || days < 1) throw new RateBackfillError("days must be a whole number ≥ 1");
  if (!(minCoverage > 0 && minCoverage <= 1)) throw new RateBackfillError("minCoverage must be in (0, 1]");
  if (!Number.isInteger(maxCandidates) || maxCandidates < 1)
    throw new RateBackfillError("maxCandidatesPerNode must be a whole number ≥ 1");

  const now = deps.now?.() ?? new Date();
  const sleep = deps.sleep ?? sleepMs;
  const toPeriod = periodOf(now.getTime() / 1000);
  const fromPeriod = toPeriod - days;

  const scanId = await deps.candidates.latestScanId();
  if (scanId === undefined) {
    throw new RateBackfillError(
      "no stored account crawl: run `crawl-accounts --all` (with DATABASE_URL) and let it finish first",
    );
  }
  const nodeIds = [...new Set(opts.nodes ?? deps.defaultNodes())].sort((a, b) => a - b);
  if (nodeIds.length === 0) throw new RateBackfillError("no nodes to back-fill");

  const nodes: NodeBackfill[] = [];
  const resumed: number[] = [];
  let requests = 0;
  for (const nodeId of nodeIds) {
    if (opts.resume) {
      const prior = deps.writer.read(nodeId);
      if (
        prior &&
        prior.status !== "failed" &&
        prior.days === days &&
        prior.fromPeriod === fromPeriod &&
        prior.toPeriod === toPeriod
      ) {
        nodes.push(prior);
        resumed.push(nodeId);
        deps.onNode?.(prior, true);
        continue;
      }
    }
    const r = await backfillNode(nodeId, {
      deps,
      sleep,
      now,
      scanId,
      days,
      fromPeriod,
      toPeriod,
      minCoverage,
      maxCandidates,
      pauseMs,
    });
    requests += r.requests;
    try {
      deps.writer.writeNode(r);
    } catch (e) {
      r.status = "failed";
      r.error = `writing the node file failed: ${errText(e)}`;
    }
    nodes.push(r);
    deps.onNode?.(r, false);
  }

  const combined = combine(nodes, {
    generatedAt: now.toISOString(),
    scanId,
    days,
    fromPeriod,
    toPeriod,
    minCoverage,
    resumed: resumed.length,
    requests,
  });
  const combinedPath = deps.writer.writeCombined(combined);
  return { scanId, days, fromPeriod, toPeriod, nodes, resumed, requests, combined, combinedPath };
}

interface NodeContext {
  deps: RateBackfillDeps;
  sleep: (ms: number) => Promise<void>;
  now: Date;
  scanId: bigint;
  days: number;
  fromPeriod: number;
  toPeriod: number;
  minCoverage: number;
  maxCandidates: number;
  pauseMs: number;
}

/** One node: candidates in order until coverage ≥ minCoverage. Never throws. */
async function backfillNode(nodeId: number, ctx: NodeContext): Promise<NodeBackfill> {
  const { deps, days, fromPeriod, toPeriod } = ctx;
  const byPeriod = new Map<number, RateObservation>();
  /** Periods two candidates disagreed on: dropped, and never refilled by a later candidate. */
  const conflicted = new Set<number>();
  const candidates: CandidateTried[] = [];
  const conflicts: RateConflict[] = [];
  const coverage = () => byPeriod.size / days;
  let error: string | null = null;

  try {
    const list = await deps.candidates.candidates(ctx.scanId, nodeId, ctx.maxCandidates);
    for (const c of list.slice(0, ctx.maxCandidates)) {
      if (coverage() >= ctx.minCoverage) break;
      if (candidates.length > 0) await ctx.sleep(ctx.pauseMs);
      const before = deps.requestCount?.();
      const tried: CandidateTried = {
        accountId: c.accountId,
        balance: c.balance,
        outcome: "used",
        stakedNodeId: null,
        requests: 0,
        payouts: 0,
        observations: 0,
        added: 0,
        rejections: [],
        error: null,
      };
      try {
        const run = await runRateOracle(deps.mirror, c.accountId, {
          days,
          now: ctx.now,
          pauseMs: ctx.pauseMs,
          sleep: ctx.sleep,
        });
        tried.stakedNodeId = run.nodeId;
        tried.requests = run.requests;
        tried.payouts = run.payouts;
        tried.observations = run.observations.length;
        tried.rejections = run.rejections;
        if (run.nodeId !== nodeId) {
          tried.outcome = "moved";
          tried.error = `now staked to node ${run.nodeId}; observations discarded`;
        } else {
          for (const o of run.observations) {
            if (o.period < fromPeriod || o.period >= toPeriod || conflicted.has(o.period)) continue;
            const kept = byPeriod.get(o.period);
            if (!kept) {
              byPeriod.set(o.period, {
                period: o.period,
                rate: o.rate,
                accountId: o.accountId,
                stakeHbar: o.stakeHbar,
                amount: o.amount,
                payoutTimestamp: o.payoutTimestamp,
                confirmedBy: [],
              });
              tried.added++;
            } else if (kept.rate === o.rate) {
              kept.confirmedBy.push(o.accountId);
            } else {
              conflicts.push({
                period: o.period,
                first: { accountId: kept.accountId, rate: kept.rate },
                other: { accountId: o.accountId, rate: o.rate },
              });
              byPeriod.delete(o.period);
              conflicted.add(o.period);
            }
          }
        }
      } catch (e) {
        tried.outcome = "error";
        tried.error = errText(e);
      }
      if (before !== undefined && deps.requestCount) tried.requests = deps.requestCount() - before;
      candidates.push(tried);
      deps.onCandidate?.(nodeId, tried, coverage());
    }
  } catch (e) {
    error = errText(e);
  }

  const observations = [...byPeriod.values()].sort((a, b) => a.period - b.period);
  const gaps: number[] = [];
  for (let p = fromPeriod; p < toPeriod; p++) if (!byPeriod.has(p)) gaps.push(p);
  const cov = coverage();
  return {
    method: RATE_ORACLE_METHOD,
    nodeId,
    scanId: ctx.scanId,
    days,
    fromPeriod,
    toPeriod,
    minCoverage: ctx.minCoverage,
    status: error !== null ? "failed" : cov >= ctx.minCoverage ? "ok" : "short",
    coverage: cov,
    observations,
    candidates,
    conflicts: conflicts.sort((a, b) => a.period - b.period),
    gaps,
    requests: candidates.reduce((s, c) => s + c.requests, 0),
    error,
    finishedAt: new Date().toISOString(),
  };
}

function combine(
  nodes: readonly NodeBackfill[],
  meta: {
    generatedAt: string;
    scanId: bigint;
    days: number;
    fromPeriod: number;
    toPeriod: number;
    minCoverage: number;
    resumed: number;
    requests: number;
  },
): CombinedRates {
  const rates: Record<string, Record<string, CombinedRateEntry>> = {};
  for (let p = meta.fromPeriod; p < meta.toPeriod; p++) rates[String(p)] = {};
  for (const n of nodes) {
    for (const o of n.observations) {
      const day = (rates[String(o.period)] ??= {});
      day[String(n.nodeId)] = {
        rate: o.rate,
        accountId: o.accountId,
        stakeHbar: o.stakeHbar,
        payoutTimestamp: o.payoutTimestamp,
        confirmedBy: o.confirmedBy,
      };
    }
  }
  const count = (s: NodeBackfill["status"]) => nodes.filter((n) => n.status === s).length;
  return {
    method: RATE_ORACLE_METHOD,
    generatedAt: meta.generatedAt,
    scanId: meta.scanId,
    days: meta.days,
    fromPeriod: meta.fromPeriod,
    toPeriod: meta.toPeriod,
    minCoverage: meta.minCoverage,
    summary: {
      nodes: nodes.length,
      ok: count("ok"),
      short: count("short"),
      failed: count("failed"),
      resumed: meta.resumed,
      requests: meta.requests,
      rates: nodes.reduce((s, n) => s + n.observations.length, 0),
      conflicts: nodes.reduce((s, n) => s + n.conflicts.length, 0),
      perNode: nodes.map((n) => ({
        nodeId: n.nodeId,
        status: n.status,
        coverage: n.coverage,
        rates: n.observations.length,
        gaps: n.gaps.length,
        conflicts: n.conflicts.length,
        candidatesTried: n.candidates.length,
        requests: n.requests,
        error: n.error,
      })),
    },
    rates,
  };
}

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** One line per node for the CLI. */
export function formatNodeLine(r: NodeBackfill, resumed: boolean): string {
  const pct = (r.coverage * 100).toFixed(1);
  const used = r.candidates.filter((c) => c.outcome === "used").length;
  const parts = [
    `node ${r.nodeId}: ${r.status}`,
    `${r.observations.length}/${r.days} days (${pct}%)`,
    `${r.gaps.length} gaps`,
    `${r.conflicts.length} conflicts`,
    `${used}/${r.candidates.length} candidates used`,
    resumed ? "resumed" : `${r.requests} requests`,
  ];
  return `${parts.join(", ")}${r.error ? ` (${r.error})` : ""}`;
}

// ── CLI arguments ──────────────────────────────────────────────────────────

export interface BackfillRatesArgs {
  days: number;
  nodes: number[] | undefined;
  out: string | undefined;
  resume: boolean;
  minCoverage: number;
  maxCandidates: number | undefined;
}

/** `backfill-rates [--days N] [--nodes 3,4,5] [--out DIR] [--resume] [--min-coverage 0.8] [--max-candidates N]` */
export function parseBackfillRatesArgs(
  args: string[],
): { ok: true; args: BackfillRatesArgs } | { ok: false; error: string } {
  let values;
  try {
    ({ values } = parseArgs({
      args,
      strict: true,
      allowPositionals: false,
      options: {
        days: { type: "string" },
        nodes: { type: "string" },
        out: { type: "string" },
        resume: { type: "boolean" },
        "min-coverage": { type: "string" },
        "max-candidates": { type: "string" },
      },
    }));
  } catch (e) {
    return { ok: false, error: errText(e) };
  }
  const days = values.days === undefined ? DEFAULT_BACKFILL_DAYS : Number(values.days);
  if (!/^\d+$/.test(values.days ?? "1") || !Number.isInteger(days) || days < 1 || days > 400) {
    return { ok: false, error: "--days must be a whole number from 1 to 400" };
  }
  let nodes: number[] | undefined;
  if (values.nodes !== undefined) {
    const list = values.nodes.split(",").map((s) => s.trim());
    if (list.length === 0 || list.some((s) => !/^\d+$/.test(s))) {
      return { ok: false, error: "--nodes must be a comma-separated list of node IDs, e.g. 3,4,5" };
    }
    nodes = [...new Set(list.map(Number))].sort((a, b) => a - b);
  }
  const minCoverage =
    values["min-coverage"] === undefined ? DEFAULT_MIN_COVERAGE : Number(values["min-coverage"]);
  if (!(minCoverage > 0 && minCoverage <= 1)) {
    return { ok: false, error: "--min-coverage must be a number in (0, 1]" };
  }
  let maxCandidates: number | undefined;
  if (values["max-candidates"] !== undefined) {
    if (!/^\d+$/.test(values["max-candidates"]) || Number(values["max-candidates"]) < 1) {
      return { ok: false, error: "--max-candidates must be a whole number ≥ 1" };
    }
    maxCandidates = Number(values["max-candidates"]);
  }
  if (values.out === "") return { ok: false, error: "--out needs a directory" };
  return {
    ok: true,
    args: { days, nodes, out: values.out, resume: values.resume ?? false, minCoverage, maxCandidates },
  };
}
