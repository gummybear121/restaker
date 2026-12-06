import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { Account, AllocatorParams, CheckResult, Segment, Snapshot } from "@restaker/core";
import {
  checkAccount,
  periodDate,
  periodOf,
  TINYBARS_PER_HBAR,
  WF_V1_PARAMS,
  wholeHbar,
} from "@restaker/core";
import type { Db, ScanRowLite } from "@restaker/db";
import { latestScanId, scanRowPages } from "@restaker/db";
import type { FileArchive } from "../archive/file-archive.ts";
import { CRAWL_MIN_TINYBAR, StaleSnapshotError } from "./crawl-accounts.ts";
import { loadArchivedSnapshot } from "./report.ts";

/**
 * Public segment statistics (build plan Phase 2 task A.4: "Weekly crawl and aggregate segment
 * statistics, published as public numbers. There is no outreach to individual prospects.").
 *
 * Built from the newest stored crawl (account_scans) and the archived snapshot of its period. The
 * output holds totals only: no account ID, no per-account row, nothing that singles out one holder.
 * - Small-cell suppression: a bucket of fewer than 5 accounts is published as "<5" with no stake or loss.
 * - Dominance: a bucket where one account holds more than half the stake publishes its count only.
 * - Complementary suppression for the removed-node rows: the hidden rows are published only as one
 *   combined "other removed nodes" total, and more rows are hidden (smallest first) until that total
 *   itself covers ≥ 5 accounts with no dominant one, so it cannot be subtracted back to a single holder.
 * Segments follow the stored classification (core checker.ts: removed, over-cap, stale, watch). Loss per
 * year is recomputed with core checkAccount against the scan period's archived snapshot, as the crawl did.
 */

export const MIN_PUBLIC_ACCOUNTS = 5;
/** A bucket is dominated when one account holds more than this share of its stake (basis points). */
export const DOMINANCE_BPS = 5_000n;
export const PUBLIC_SEGMENTS = ["removed", "over-cap", "stale", "watch"] as const;
export type PublicSegmentName = (typeof PUBLIC_SEGMENTS)[number];

/** A count, or "<5" for a small bucket, or "hidden" for a row withheld to protect another. */
export type PublicCount = number | "<5" | "hidden";

export interface PublicSegment {
  accounts: PublicCount;
  /** Σ whole HBAR, or null when withheld. */
  stakeHbar: string | null;
  /** Σ reward lost per year at the period's rates versus R, whole HBAR, or null when withheld. */
  lossPerYearHbar: string | null;
}

export interface PublicRemovedNode {
  nodeId: number;
  accounts: PublicCount;
  stakeHbar: string | null;
}

export interface PublicSegmentStats {
  kind: "restaker.segment-stats";
  version: 1;
  period: number;
  /** UTC date of the period. */
  date: string;
  /** When the crawl started (the scan key), ISO time. */
  scannedAt: string;
  /** Accounts at or above this balance were crawled. */
  crawlThresholdHbar: string;
  /** R the losses are measured against, tinybar per HBAR per day. */
  networkRate: string;
  /** β of the watch segment, basis points. */
  bufferBps: number;
  accountsScanned: number;
  segments: Record<PublicSegmentName, PublicSegment>;
  /** Removed node IDs still holding stake, largest published first. */
  removedNodes: PublicRemovedNode[];
  /** The withheld removed-node rows together; null when there are none or the total is itself too small. */
  otherRemovedNodes: { nodes: number; accounts: number; stakeHbar: string } | null;
  suppression: { minAccounts: number; dominanceBps: number };
}

/** What the job reads from the database. */
export interface ScanSource {
  latestScanId(): Promise<bigint | undefined>;
  rowPages(scanId: bigint): AsyncIterable<readonly ScanRowLite[]>;
}

export function dbScanSource(db: Db): ScanSource {
  return { latestScanId: () => latestScanId(db), rowPages: (scanId) => scanRowPages(db, scanId) };
}

export interface SegmentStatsDeps {
  archive: FileArchive;
  scans: ScanSource;
}

export interface SegmentStatsOptions {
  /** Defaults to the newest stored scan. */
  scanId?: bigint;
  /** The balance floor the crawl used (crawl-accounts --min-hbar); defaults to the plan's 10k HBAR. */
  crawlThresholdTinybar?: bigint;
  params?: AllocatorParams;
  /** Also write the JSON here. */
  out?: string;
}

export class SegmentStatsError extends Error {
  override name = "SegmentStatsError";
}

interface Bucket {
  accounts: number;
  stakeHbar: bigint;
  lossPerYear: bigint;
  /** Largest single account in the bucket, whole HBAR. */
  maxHbar: bigint;
}

const empty = (): Bucket => ({ accounts: 0, stakeHbar: 0n, lossPerYear: 0n, maxHbar: 0n });

function add(b: Bucket, hbar: bigint, loss: bigint): void {
  b.accounts += 1;
  b.stakeHbar += hbar;
  b.lossPerYear += loss;
  if (hbar > b.maxHbar) b.maxHbar = hbar;
}

function merge(into: Bucket, b: Bucket): void {
  into.accounts += b.accounts;
  into.stakeHbar += b.stakeHbar;
  into.lossPerYear += b.lossPerYear;
  if (b.maxHbar > into.maxHbar) into.maxHbar = b.maxHbar;
}

/** Publishable: enough accounts and no single dominant one. */
function safe(b: Bucket): boolean {
  return b.accounts >= MIN_PUBLIC_ACCOUNTS && b.maxHbar * 10_000n <= DOMINANCE_BPS * b.stakeHbar;
}

const isPublic = (s: Segment): s is PublicSegmentName => (PUBLIC_SEGMENTS as readonly Segment[]).includes(s);

/** A stored crawl row as the mirror account the checker reads (pending_reward is not stored). */
function asAccount(r: ScanRowLite, scanId: bigint): Account {
  return {
    account: r.accountId,
    balance: { balance: r.balance, timestamp: `${scanId}.000000000` },
    deleted: false,
    decline_reward: r.declineReward,
    pending_reward: 0n,
    staked_node_id: r.stakedNodeId,
    staked_account_id: null,
    stake_period_start: r.stakePeriodStart,
  };
}

/**
 * The archived snapshot of a stored scan's period: the one the crawl classified against. Throws
 * StaleSnapshotError when that period is not archived.
 */
export function scanPeriodSnapshot(
  archive: FileArchive,
  scanId: bigint,
): { period: number; snapshot: Snapshot } {
  const period = periodOf(Number(scanId));
  if (!archive.has(period)) {
    throw new StaleSnapshotError(`period ${period} of scan ${scanId} is not archived`);
  }
  return { period, snapshot: loadArchivedSnapshot(archive, period) };
}

/**
 * Re-checks one stored crawl row with core checkAccount against its scan period's snapshot, as the
 * crawl did. The stored row holds every input the loss depends on (balance, node, decline_reward);
 * pending_reward is not stored, so pendingRewardPhantom is always false here.
 */
export function recheckScanRow(
  row: ScanRowLite,
  scanId: bigint,
  snapshot: Snapshot,
  params: AllocatorParams = WF_V1_PARAMS,
): CheckResult {
  return checkAccount(asAccount(row, scanId), snapshot, params);
}

/** The `segment-stats` job: aggregate the newest stored crawl into the public JSON. */
export async function runSegmentStats(
  deps: SegmentStatsDeps,
  opts: SegmentStatsOptions = {},
): Promise<PublicSegmentStats> {
  const scanId = opts.scanId ?? (await deps.scans.latestScanId());
  if (scanId === undefined) throw new SegmentStatsError("no stored account scan; run crawl-accounts --all");
  const { period, snapshot } = scanPeriodSnapshot(deps.archive, scanId);
  const params = opts.params ?? WF_V1_PARAMS;

  const segments = Object.fromEntries(PUBLIC_SEGMENTS.map((s) => [s, empty()])) as Record<
    PublicSegmentName,
    Bucket
  >;
  const removed = new Map<number, Bucket>();
  let scanned = 0;
  for await (const page of deps.scans.rowPages(scanId)) {
    for (const row of page) {
      scanned += 1;
      if (!isPublic(row.segment)) continue;
      const hbar = wholeHbar(row.balance);
      const loss = recheckScanRow(row, scanId, snapshot, params).lossPerYear;
      add(segments[row.segment], hbar, loss);
      if (row.segment === "removed" && row.stakedNodeId !== null) {
        let b = removed.get(row.stakedNodeId);
        if (!b) removed.set(row.stakedNodeId, (b = empty()));
        add(b, hbar, loss);
      }
    }
  }
  if (scanned === 0) throw new SegmentStatsError(`scan ${scanId} holds no accounts`);

  const stats: PublicSegmentStats = {
    kind: "restaker.segment-stats",
    version: 1,
    period,
    date: periodDate(period),
    scannedAt: new Date(Number(scanId) * 1000).toISOString(),
    crawlThresholdHbar: wholeHbar(opts.crawlThresholdTinybar ?? CRAWL_MIN_TINYBAR).toString(),
    networkRate: snapshot.previousRate.toString(),
    bufferBps: Number(params.bufferBps),
    accountsScanned: scanned,
    segments: Object.fromEntries(PUBLIC_SEGMENTS.map((s) => [s, publicSegment(segments[s])])) as Record<
      PublicSegmentName,
      PublicSegment
    >,
    ...publicRemovedNodes(removed),
    suppression: { minAccounts: MIN_PUBLIC_ACCOUNTS, dominanceBps: Number(DOMINANCE_BPS) },
  };
  if (opts.out !== undefined) writeSegmentStats(opts.out, stats);
  return stats;
}

const hbarString = (tinybar: bigint) => (tinybar / TINYBARS_PER_HBAR).toString();

function publicSegment(b: Bucket): PublicSegment {
  if (b.accounts < MIN_PUBLIC_ACCOUNTS) {
    return { accounts: b.accounts === 0 ? 0 : "<5", stakeHbar: null, lossPerYearHbar: null };
  }
  if (!safe(b)) return { accounts: b.accounts, stakeHbar: null, lossPerYearHbar: null };
  return {
    accounts: b.accounts,
    stakeHbar: b.stakeHbar.toString(),
    lossPerYearHbar: hbarString(b.lossPerYear),
  };
}

function publicRemovedNodes(
  removed: ReadonlyMap<number, Bucket>,
): Pick<PublicSegmentStats, "removedNodes" | "otherRemovedNodes"> {
  // Largest first; ties by node ID
  const rows = [...removed.entries()].sort(([a, x], [b, y]) =>
    x.stakeHbar !== y.stakeHbar ? (x.stakeHbar > y.stakeHbar ? -1 : 1) : a - b,
  );
  const hidden = new Set(rows.filter(([, b]) => !safe(b)).map(([id]) => id));
  const other = () => {
    const o = empty();
    for (const [id, b] of rows) if (hidden.has(id)) merge(o, b);
    return o;
  };
  // Hide the smallest published rows until the withheld total is itself publishable (or all are hidden)
  for (let i = rows.length - 1; i >= 0 && hidden.size > 0 && !safe(other()); i--) {
    const id = rows[i]?.[0];
    if (id !== undefined) hidden.add(id);
  }
  const o = other();
  return {
    removedNodes: rows.map(([nodeId, b]) => {
      if (!hidden.has(nodeId)) return { nodeId, accounts: b.accounts, stakeHbar: b.stakeHbar.toString() };
      return { nodeId, accounts: b.accounts < MIN_PUBLIC_ACCOUNTS ? "<5" : "hidden", stakeHbar: null };
    }),
    otherRemovedNodes:
      hidden.size > 0 && safe(o)
        ? { nodes: hidden.size, accounts: o.accounts, stakeHbar: o.stakeHbar.toString() }
        : null,
  };
}

export function segmentStatsJson(stats: PublicSegmentStats): string {
  return JSON.stringify(stats, null, 2);
}

export function writeSegmentStats(path: string, stats: PublicSegmentStats): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${segmentStatsJson(stats)}\n`);
}
