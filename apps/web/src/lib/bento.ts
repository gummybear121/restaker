import type { NodeHealthRow, Wire } from "@restaker/core";
import type { SegmentsResponse } from "./api.ts";

/**
 * The home page's bento readings, derived from the engine's node-health rows (the same wire rows the
 * node table shows). Counts and picks only: no figure is computed here that the table does not already
 * show, except the two counts, which golden.test.ts recomputes from the engine.
 */
type Row = Wire<NodeHealthRow>;

export interface NetworkSummary {
  /** Live nodes in the snapshot. */
  total: number;
  /** Nodes that can still take stake while staying 10% under their cap (room above zero). */
  withRoom: number;
  /** The node with the most room; the lowest node ID wins a tie. Undefined when no node has room. */
  mostRoom: Row | undefined;
  /** The fullest node over its cap; the lowest node ID wins a tie. Undefined when no node is over. */
  fullestOver: Row | undefined;
}

export function networkSummary(rows: readonly Row[]): NetworkSummary {
  let withRoom = 0;
  let mostRoom: Row | undefined;
  let fullestOver: Row | undefined;
  for (const r of rows) {
    const room = BigInt(r.room);
    if (room > 0n) {
      withRoom += 1;
      if (mostRoom === undefined || room > BigInt(mostRoom.room)) mostRoom = r;
      else if (room === BigInt(mostRoom.room) && r.nodeId < mostRoom.nodeId) mostRoom = r;
    }
    if (r.flags.includes("over-cap")) {
      const fill = BigInt(r.fillBps);
      if (fullestOver === undefined || fill > BigInt(fullestOver.fillBps)) fullestOver = r;
      else if (fill === BigInt(fullestOver.fillBps) && r.nodeId < fullestOver.nodeId) fullestOver = r;
    }
  }
  return { total: rows.length, withRoom, mostRoom, fullestOver };
}

/** 200% of the cap, in basis points: the top of the fill line's scale (the cap sits halfway up). */
const SCALE_BPS = 20_000n;

/**
 * An SVG path through every node's fill, left to right in table order, on a 0–200% scale drawn in a
 * `width` × `height` box (the cap is the horizontal midline). Fill is a ratio, not money: converting
 * it to a float coordinate for drawing never touches a displayed number. Smoothed with a Catmull-Rom
 * spline so it reads as a hand-drawn trace. Empty when there are fewer than two nodes.
 */
export function fillLine(rows: readonly Row[], width: number, height: number): string {
  if (rows.length < 2) return "";
  const pts = rows.map((r, i): [number, number] => {
    const b = BigInt(r.fillBps);
    const clamped = b < 0n ? 0n : b > SCALE_BPS ? SCALE_BPS : b;
    const x = (i / (rows.length - 1)) * width;
    const y = height - (Number(clamped) / Number(SCALE_BPS)) * height;
    return [x, y];
  });
  const f = (n: number) => n.toFixed(1);
  const first = pts[0];
  if (!first) return "";
  let d = `M${f(first[0])} ${f(first[1])}`;
  for (let i = 0; i < pts.length - 1; i++) {
    const p0 = pts[i - 1] ?? pts[i];
    const p1 = pts[i];
    const p2 = pts[i + 1];
    const p3 = pts[i + 2] ?? p2;
    if (!p0 || !p1 || !p2 || !p3) continue;
    const c1x = p1[0] + (p2[0] - p0[0]) / 6;
    const c1y = p1[1] + (p2[1] - p0[1]) / 6;
    const c2x = p2[0] - (p3[0] - p1[0]) / 6;
    const c2y = p2[1] - (p3[1] - p1[1]) / 6;
    d += ` C${f(c1x)} ${f(c1y)} ${f(c2x)} ${f(c2y)} ${f(p2[0])} ${f(p2[1])}`;
  }
  return d;
}

export interface CrawlReading {
  /** Accounts in the crawl staked to a removed node (earning nothing). */
  removedAccounts: number;
  /** Their stake, tinybar as a decimal string. */
  removedStakeTinybar: string;
  /** Accounts staked to a node over its cap, when the count is published. */
  overCapAccounts: number | undefined;
  /**
   * Rewards missed in a year (tinybar, decimal string) by the removed-node accounts plus, when their count
   * is shown, the over-cap accounts; undefined when either loss is not published or the sum is zero.
   */
  lossPerYearTinybar: string | undefined;
  /** The crawl's UTC date, YYYY-MM-DD. */
  date: string;
}

const tinybarText = (v: string | null | undefined): bigint | undefined =>
  typeof v === "string" && /^\d+$/.test(v) ? BigInt(v) : undefined;

/**
 * The removed-node reading from the account crawl, or undefined when the response does not carry a
 * published count and stake for it (withheld, "<5", missing or malformed): the page then falls back to
 * the snapshot's readings and never shows a placeholder.
 */
export function crawlReading(res: SegmentsResponse): CrawlReading | undefined {
  if (!Array.isArray(res.segments)) return undefined;
  const removed = res.segments.find((s) => s.segment === "removed");
  if (removed === undefined || typeof removed.accounts !== "number" || removed.accounts <= 0)
    return undefined;
  if (removed.stakeTinybar === null || !/^\d+$/.test(removed.stakeTinybar)) return undefined;
  const date = /^\d{4}-\d{2}-\d{2}/.exec(res.scannedAt)?.[0];
  if (date === undefined) return undefined;
  const overCap = res.segments.find((s) => s.segment === "over-cap");
  const overCapAccounts =
    typeof overCap?.accounts === "number" && overCap.accounts > 0 ? overCap.accounts : undefined;
  const removedLoss = tinybarText(removed.lossPerYearTinybar);
  const overCapLoss = overCapAccounts === undefined ? 0n : tinybarText(overCap?.lossPerYearTinybar);
  const loss = removedLoss === undefined || overCapLoss === undefined ? 0n : removedLoss + overCapLoss;
  return {
    removedAccounts: removed.accounts,
    removedStakeTinybar: removed.stakeTinybar,
    overCapAccounts,
    lossPerYearTinybar: loss > 0n ? loss.toString() : undefined,
    date,
  };
}
