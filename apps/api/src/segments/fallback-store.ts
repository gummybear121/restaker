import type { SegmentStore } from "./routes.ts";

/**
 * The first store that has a scan: the database's own crawl once one is stored, else the published
 * snapshot. A database attached before its first crawl must not hide the published figures.
 */
export function firstStoreWithScan(...stores: SegmentStore[]): SegmentStore {
  return {
    async latest() {
      for (const store of stores) {
        const scan = await store.latest();
        if (scan !== undefined) return scan;
      }
      return undefined;
    },
  };
}
