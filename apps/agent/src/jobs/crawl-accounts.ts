import type { ScanSummary } from "@restaker/core";
import { checkAccount, periodOf, ScanAccumulator } from "@restaker/core";
import type { AccountScanRow, Db } from "@restaker/db";
import { segment as segmentEnum, storeAccountScan, storeScanSegmentLosses } from "@restaker/db";
import type { CrawlOptions, Mirror } from "@restaker/hedera";
import { crawlAccounts } from "@restaker/hedera";
import type { FileArchive } from "../archive/file-archive.ts";
import { loadArchivedSnapshot } from "./report.ts";

/** 10k HBAR: the plan's crawl threshold (Section 3.4), in tinybar. */
export const CRAWL_MIN_TINYBAR = 1_000_000_000_000n;

export interface CrawlJobDeps {
  mirror: Mirror;
  archive: FileArchive;
  db?: Db;
}

export interface CrawlJobOptions extends Pick<
  CrawlOptions,
  "limit" | "maxPages" | "minIntervalMs" | "sleep"
> {
  minTinybar?: bigint;
  now?: Date;
  /** Progress callback, once per page. */
  onPage?: (page: number, accounts: number) => void;
}

export interface CrawlJobResult {
  /** Unix seconds when the crawl started; the account_scans key. */
  scanId: bigint;
  period: number;
  pages: number;
  /** False when maxPages stopped the crawl before the mirror's last page. */
  complete: boolean;
  /** Deleted accounts the mirror still lists; not classified. */
  deleted: number;
  /**
   * Rows written to account_scans: only a complete crawl is stored, together with its loss per year
   * per segment (account_scan_segments).
   */
  stored: number;
  summary: ScanSummary;
}

export class StaleSnapshotError extends Error {
  override name = "StaleSnapshotError";
}

/**
 * Weekly `crawl-accounts` job (build plan Section 4.5; Phase 2 task A): crawl every account at or
 * above 10k HBAR, classify each against today's archived snapshot, and total the segments. The
 * classification needs today's snapshot (Section 3.4: never from a snapshot that is not today's), so
 * the job refuses to start without it. A partial crawl (maxPages) only reports; it is not stored, so
 * the newest stored scan is always a whole one.
 */
export async function runAccountCrawl(
  deps: CrawlJobDeps,
  opts: CrawlJobOptions = {},
): Promise<CrawlJobResult> {
  const now = opts.now ?? new Date();
  const period = periodOf(now.getTime() / 1000);
  if (!deps.archive.has(period)) {
    throw new StaleSnapshotError(`period ${period} is not archived yet; run the snapshot first`);
  }
  const snapshot = loadArchivedSnapshot(deps.archive, period);
  const scanId = BigInt(Math.floor(now.getTime() / 1000));
  const acc = new ScanAccumulator(period);
  const rows: AccountScanRow[] = [];
  let pages = 0;
  let complete = false;
  let deleted = 0;

  const crawlOpts: CrawlOptions = {};
  if (opts.limit !== undefined) crawlOpts.limit = opts.limit;
  if (opts.maxPages !== undefined) crawlOpts.maxPages = opts.maxPages;
  if (opts.minIntervalMs !== undefined) crawlOpts.minIntervalMs = opts.minIntervalMs;
  if (opts.sleep !== undefined) crawlOpts.sleep = opts.sleep;

  for await (const page of crawlAccounts(deps.mirror, opts.minTinybar ?? CRAWL_MIN_TINYBAR, crawlOpts)) {
    pages = page.page;
    complete = page.last;
    for (const a of page.accounts) {
      if (a.deleted) {
        deleted += 1;
        continue;
      }
      const r = checkAccount(a, snapshot);
      acc.add(r);
      rows.push({
        scanId,
        accountId: a.account,
        balance: a.balance.balance,
        stakedNodeId: a.staked_node_id,
        declineReward: a.decline_reward,
        stakePeriodStart: a.stake_period_start,
        segment: r.segment,
      });
    }
    opts.onPage?.(page.page, page.accounts.length);
  }

  const summary = acc.summary();
  let stored = 0;
  if (complete && deps.db) {
    stored = await storeAccountScan(deps.db, rows);
    await storeScanSegmentLosses(
      deps.db,
      scanId,
      segmentEnum.enumValues.map((s) => ({ segment: s, lossPerYear: summary.segments[s].lossPerYear })),
    );
  }
  return { scanId, period, pages, complete, deleted, stored, summary };
}
