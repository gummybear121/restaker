import { PUBLISHED_SEGMENTS } from "./published-snapshot.ts";
import type { SegmentsResponse, SegmentStore } from "./routes.ts";

/**
 * The segments for a deployment without a database (the Vercel API): the response last published from
 * the database, checked into published-snapshot.ts by scripts/export-segments.ts. It holds only what
 * GET /v1/mainnet/segments already makes public (totals after the disclosure rules, no account and no
 * largest balance), and its scanId and scannedAt say which crawl it is.
 */
export function createPublishedSegmentStore(published: SegmentsResponse = PUBLISHED_SEGMENTS): SegmentStore {
  return { latest: async () => published };
}
