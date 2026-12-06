import type { AllocatorParams, Segment } from "@restaker/core";
import { WF_V1_PARAMS } from "@restaker/core";
import type { Db, ScanSegmentLoss } from "@restaker/db";
import { segment as segmentEnum, storeScanSegmentLosses } from "@restaker/db";
import type { FileArchive } from "../archive/file-archive.ts";
import type { ScanSource } from "./segment-stats.ts";
import { recheckScanRow, scanPeriodSnapshot, SegmentStatsError } from "./segment-stats.ts";

/**
 * The `scan-losses` job: the reward lost per year per segment of one stored crawl, recomputed from
 * the stored rows and the archived snapshot of the scan's period with the same per-row check as
 * segment-stats, then stored in account_scan_segments. Pure computation over Postgres and the
 * archive: no mirror request. crawl-accounts stores the same totals itself for every new whole crawl;
 * this job fills them in for a scan stored before that, or re-derives them.
 */

export interface ScanLossesDeps {
  archive: FileArchive;
  scans: ScanSource;
  store(scanId: bigint, rows: readonly ScanSegmentLoss[]): Promise<void>;
}

export function dbScanLossStore(db: Db): ScanLossesDeps["store"] {
  return (scanId, rows) => storeScanSegmentLosses(db, scanId, rows);
}

export interface ScanLossesOptions {
  /** Defaults to the newest stored scan. */
  scanId?: bigint;
  params?: AllocatorParams;
}

export interface ScanLossesResult {
  scanId: bigint;
  period: number;
  accounts: number;
  /** Σ loss per year by stored segment, tinybar; every segment present. */
  lossPerYear: Record<Segment, bigint>;
  /**
   * Rows whose re-check lands in another segment than the stored one. Zero when the archive holds the
   * snapshot the crawl used; anything else means the inputs differ and the totals deserve a look.
   */
  reclassified: number;
}

export async function runScanLosses(
  deps: ScanLossesDeps,
  opts: ScanLossesOptions = {},
): Promise<ScanLossesResult> {
  const scanId = opts.scanId ?? (await deps.scans.latestScanId());
  if (scanId === undefined) throw new SegmentStatsError("no stored account scan; run crawl-accounts --all");
  const { period, snapshot } = scanPeriodSnapshot(deps.archive, scanId);
  const params = opts.params ?? WF_V1_PARAMS;

  const lossPerYear = Object.fromEntries(segmentEnum.enumValues.map((s) => [s, 0n])) as Record<
    Segment,
    bigint
  >;
  let accounts = 0;
  let reclassified = 0;
  for await (const page of deps.scans.rowPages(scanId)) {
    for (const row of page) {
      accounts += 1;
      const r = recheckScanRow(row, scanId, snapshot, params);
      lossPerYear[row.segment] += r.lossPerYear;
      if (r.segment !== row.segment) reclassified += 1;
    }
  }
  if (accounts === 0) throw new SegmentStatsError(`scan ${scanId} holds no accounts`);

  await deps.store(
    scanId,
    segmentEnum.enumValues.map((s) => ({ segment: s, lossPerYear: lossPerYear[s] })),
  );
  return { scanId, period, accounts, lossPerYear, reclassified };
}
