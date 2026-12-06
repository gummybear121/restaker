import type { Db } from "@restaker/db";
import { latestScanId, scanSegmentLosses, segmentTotals } from "@restaker/db";
import type { SegmentStore } from "./routes.ts";

/**
 * The segment totals over packages/db: the newest scan ID, then one grouped query on its rows and the
 * scan's stored loss per segment (account_scan_segments), if any.
 */
export function createDbSegmentStore(conn: Db): SegmentStore {
  return {
    async latest() {
      const scanId = await latestScanId(conn);
      if (scanId === undefined) return undefined;
      const [totals, losses] = await Promise.all([
        segmentTotals(conn, scanId),
        scanSegmentLosses(conn, scanId),
      ]);
      return { scanId, totals, losses };
    },
  };
}
