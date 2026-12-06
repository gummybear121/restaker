import type { FastifyInstance } from "fastify";
import { periodOf } from "@restaker/core";

/**
 * GET /v1/mainnet/segments: public totals from the newest stored account crawl (every mainnet account
 * at or above the crawl's minimum balance, classified against that day's snapshot by core checkAccount).
 *
 * Totals only: no account ID and no per-account row. The same disclosure rules as the agent's
 * segment-stats job apply to every published bucket:
 * - fewer than 5 accounts: the count is published as "<5" and the stake is withheld;
 * - one account holds more than half the bucket's stake: the stake is withheld.
 * A withheld stake withholds the bucket's reward lost per year too. The loss is Σ per account of
 * whole-HBAR stake × (R − the node's rate) × 365 at the scan period's rates (core checkAccount), stored
 * per segment by crawl-accounts or scan-losses; it is null while none is stored for the scan.
 * Only a whole crawl is ever stored (crawl-accounts), so the newest scan is a completed one.
 */

/** The stored classification (core checker.ts), in display order. */
export const SEGMENT_ORDER = [
  "removed",
  "over-cap",
  "stale",
  "watch",
  "declined",
  "not-node-staked",
  "fine",
] as const;
export type SegmentName = (typeof SEGMENT_ORDER)[number];

export const MIN_PUBLIC_ACCOUNTS = 5;
/** A bucket is dominated when one account holds more than this share of its stake (basis points). */
export const DOMINANCE_BPS = 5_000n;

export interface SegmentTotalRecord {
  segment: SegmentName;
  accounts: number;
  /** Σ balance, tinybar. */
  stake: bigint;
  /** Largest single balance, tinybar; used for the dominance rule and never sent. */
  maxBalance: bigint;
}

export interface SegmentScan {
  /** The crawl's start time in Unix seconds (crawl-accounts uses it as the scan ID). */
  scanId: bigint;
  totals: readonly SegmentTotalRecord[];
  /** Σ reward lost per year per segment, tinybar; undefined when none is stored for the scan. */
  losses: ReadonlyMap<SegmentName, bigint> | undefined;
}

export interface SegmentStore {
  /**
   * The newest stored scan, or undefined when no crawl has been stored. A store without the raw rows
   * (published-store.ts) returns a response already published, which is served as it is.
   */
  latest(): Promise<SegmentScan | SegmentsResponse | undefined>;
}

export interface PublicSegmentRow {
  segment: SegmentName;
  accounts: number | "<5";
  /** Σ balance in tinybar as a decimal string, or null when withheld. */
  stakeTinybar: string | null;
  /** Σ reward lost per year in tinybar as a decimal string; null when withheld or not stored. */
  lossPerYearTinybar: string | null;
}

export interface SegmentsResponse {
  scanId: string;
  /** The staking period (UTC day) the crawl classified against. */
  period: number;
  /** When the crawl started (ISO 8601). */
  scannedAt: string;
  segments: PublicSegmentRow[];
  /**
   * Sums over every segment. A sum is withheld (null) when it would let the withheld buckets be
   * worked out by subtraction and those buckets together would still single out a holder.
   */
  totals: {
    accounts: number | null;
    stakeTinybar: string | null;
    /** Σ reward lost per year over every segment, tinybar; null when not stored or withheld. */
    lossPerYearTinybar: string | null;
  };
}

/** One segment's public row; `loss` is the stored loss per year, or undefined when none is stored. */
export function publicSegment(
  segment: SegmentName,
  t: SegmentTotalRecord | undefined,
  loss: bigint | undefined,
): PublicSegmentRow {
  const accounts = t?.accounts ?? 0;
  const stake = t?.stake ?? 0n;
  if (accounts > 0 && accounts < MIN_PUBLIC_ACCOUNTS) {
    return { segment, accounts: "<5", stakeTinybar: null, lossPerYearTinybar: null };
  }
  const dominated = t !== undefined && stake > 0n && t.maxBalance * 10_000n > stake * DOMINANCE_BPS;
  if (dominated) return { segment, accounts, stakeTinybar: null, lossPerYearTinybar: null };
  return {
    segment,
    accounts,
    stakeTinybar: stake.toString(),
    lossPerYearTinybar: loss === undefined ? null : loss.toString(),
  };
}

/**
 * Complementary suppression (as segment-stats does for removed nodes): total minus the published rows
 * gives the withheld buckets' combined figures. Those are safe only if together they cover at least
 * MIN_PUBLIC_ACCOUNTS accounts with no account holding more than half their stake.
 */
export function totalsDisclosure(
  rows: readonly PublicSegmentRow[],
  byName: ReadonlyMap<SegmentName, SegmentTotalRecord>,
): { accounts: boolean; stake: boolean } {
  let accounts = 0;
  let stake = 0n;
  let maxBalance = 0n;
  let countHidden = false;
  for (const r of rows) {
    if (r.stakeTinybar !== null) continue;
    const t = byName.get(r.segment);
    if (!t) continue;
    accounts += t.accounts;
    stake += t.stake;
    if (t.maxBalance > maxBalance) maxBalance = t.maxBalance;
    if (r.accounts === "<5") countHidden = true;
  }
  if (accounts === 0) return { accounts: true, stake: true };
  const safe = accounts >= MIN_PUBLIC_ACCOUNTS && maxBalance * 10_000n <= stake * DOMINANCE_BPS;
  return { accounts: !countHidden || accounts >= MIN_PUBLIC_ACCOUNTS, stake: safe };
}

export function segmentsResponse(scan: SegmentScan): SegmentsResponse {
  const seconds = Number(scan.scanId);
  const byName = new Map(scan.totals.map((t) => [t.segment, t]));
  // Losses are stored for every segment; a segment missing from a stored set lost nothing
  const segments = SEGMENT_ORDER.map((s) =>
    publicSegment(s, byName.get(s), scan.losses === undefined ? undefined : (scan.losses.get(s) ?? 0n)),
  );
  const show = totalsDisclosure(segments, byName);
  return {
    scanId: scan.scanId.toString(),
    period: periodOf(seconds),
    scannedAt: new Date(seconds * 1000).toISOString(),
    segments,
    totals: {
      accounts: show.accounts ? scan.totals.reduce((n, t) => n + t.accounts, 0) : null,
      stakeTinybar: show.stake ? scan.totals.reduce((n, t) => n + t.stake, 0n).toString() : null,
      lossPerYearTinybar:
        scan.losses === undefined || !show.stake
          ? null
          : [...scan.losses.values()].reduce((n, v) => n + v, 0n).toString(),
    },
  };
}

export function registerSegmentRoutes(app: FastifyInstance, opts: { store: SegmentStore }): void {
  app.get("/v1/mainnet/segments", async (_req, reply) => {
    const scan = await opts.store.latest();
    if (!scan) {
      void reply.header("cache-control", "no-store");
      return reply.code(404).send({ error: "not_found", message: "no account crawl has been stored yet" });
    }
    void reply.header("cache-control", "public, max-age=300");
    return "segments" in scan ? scan : segmentsResponse(scan);
  });
}
