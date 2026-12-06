import { and, count, desc, eq, sql, sum } from "drizzle-orm";
import { accountScans, accountScanSegments } from "./schema.ts";
import type { Db } from "./store.ts";

export type AccountScanRow = typeof accountScans.$inferInsert;

const CHUNK = 1_000;

/** Stores one crawl's classified accounts. Re-storing the same (scan, account) is a no-op. */
export async function storeAccountScan(db: Db, rows: readonly AccountScanRow[]): Promise<number> {
  let inserted = 0;
  for (let i = 0; i < rows.length; i += CHUNK) {
    const r = await db
      .insert(accountScans)
      .values(rows.slice(i, i + CHUNK))
      .onConflictDoNothing()
      .returning({ accountId: accountScans.accountId });
    inserted += r.length;
  }
  return inserted;
}

/** The newest scan ID, or undefined when no crawl has been stored. */
export async function latestScanId(db: Db): Promise<bigint | undefined> {
  const [row] = await db
    .select({ scanId: accountScans.scanId })
    .from(accountScans)
    .orderBy(desc(accountScans.scanId))
    .limit(1);
  return row?.scanId;
}

export interface OracleCandidateRow {
  accountId: string;
  /** Balance at crawl time, tinybar. */
  balance: bigint;
}

/**
 * Rate-oracle candidates for one node in one scan: accounts staked directly to the node that do not
 * decline rewards, largest balance first, ties by account ID. Deterministic for a given scan.
 */
export async function oracleCandidates(
  db: Db,
  scanId: bigint,
  nodeId: number,
  limit: number,
): Promise<OracleCandidateRow[]> {
  return db
    .select({ accountId: accountScans.accountId, balance: accountScans.balance })
    .from(accountScans)
    .where(
      and(
        eq(accountScans.scanId, scanId),
        eq(accountScans.stakedNodeId, nodeId),
        eq(accountScans.declineReward, false),
      ),
    )
    .orderBy(desc(accountScans.balance), accountScans.accountId)
    .limit(limit);
}

export interface RemovedNodeStake {
  nodeId: number;
  accounts: number;
  /** Σ balance, tinybar. */
  balance: bigint;
}

/** Stake still on removed node IDs in one scan, by node, largest first (the node-health page row). */
export async function removedNodeStake(db: Db, scanId: bigint): Promise<RemovedNodeStake[]> {
  const total = sum(accountScans.balance);
  const rows = await db
    .select({ nodeId: accountScans.stakedNodeId, accounts: count(), balance: total })
    .from(accountScans)
    .where(and(eq(accountScans.scanId, scanId), eq(accountScans.segment, "removed")))
    .groupBy(accountScans.stakedNodeId)
    .orderBy(desc(total), accountScans.stakedNodeId);
  return rows
    .filter((r): r is typeof r & { nodeId: number } => r.nodeId !== null)
    .map((r) => ({ nodeId: r.nodeId, accounts: r.accounts, balance: BigInt(r.balance ?? "0") }));
}

export interface SegmentTotal {
  segment: AccountScanRow["segment"];
  accounts: number;
  /** Σ balance, tinybar. */
  stake: bigint;
  /** The largest single balance in the segment, tinybar (for the dominance rule; never published). */
  maxBalance: bigint;
}

/** Accounts and stake per segment in one scan: one grouped query on the scan's rows. */
export async function segmentTotals(db: Db, scanId: bigint): Promise<SegmentTotal[]> {
  const rows = await db
    .select({
      segment: accountScans.segment,
      accounts: count(),
      stake: sql<string>`coalesce(sum(${accountScans.balance}), 0)::text`,
      maxBalance: sql<string>`coalesce(max(${accountScans.balance}), 0)::text`,
    })
    .from(accountScans)
    .where(eq(accountScans.scanId, scanId))
    .groupBy(accountScans.segment);
  return rows.map((r) => ({
    segment: r.segment,
    accounts: r.accounts,
    stake: BigInt(r.stake),
    maxBalance: BigInt(r.maxBalance),
  }));
}

export interface ScanSegmentLoss {
  segment: AccountScanRow["segment"];
  /** Σ reward lost per year in the segment, tinybar. */
  lossPerYear: bigint;
}

/**
 * Stores the reward lost per year per segment of one scan. Idempotent: storing a segment again
 * replaces its loss (a recomputation from the same rows gives the same value).
 */
export async function storeScanSegmentLosses(
  db: Db,
  scanId: bigint,
  rows: readonly ScanSegmentLoss[],
): Promise<void> {
  if (rows.length === 0) return;
  await db
    .insert(accountScanSegments)
    .values(rows.map((r) => ({ scanId, segment: r.segment, lossPerYear: r.lossPerYear })))
    .onConflictDoUpdate({
      target: [accountScanSegments.scanId, accountScanSegments.segment],
      set: { lossPerYear: sql`excluded.loss_per_year` },
    });
}

/** The stored loss per year per segment of one scan, tinybar, or undefined when none is stored. */
export async function scanSegmentLosses(
  db: Db,
  scanId: bigint,
): Promise<Map<AccountScanRow["segment"], bigint> | undefined> {
  const rows = await db
    .select({ segment: accountScanSegments.segment, lossPerYear: accountScanSegments.lossPerYear })
    .from(accountScanSegments)
    .where(eq(accountScanSegments.scanId, scanId));
  if (rows.length === 0) return undefined;
  return new Map(rows.map((r) => [r.segment, r.lossPerYear]));
}
