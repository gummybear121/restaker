import type { Db } from "@restaker/db";
import { latestScanId, segmentTotals } from "@restaker/db";
import type { SegmentStore } from "./routes.ts";

/** The segment totals over packages/db: the newest scan ID, then one grouped query on its rows. */
export function createDbSegmentStore(conn: Db): SegmentStore {
  return {
    async latest() {
      const scanId = await latestScanId(conn);
      if (scanId === undefined) return undefined;
      return { scanId, totals: await segmentTotals(conn, scanId) };
    },
  };
}
