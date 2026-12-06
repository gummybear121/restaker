import type { LedgerMessage } from "@restaker/core";
import { hbar } from "./format.ts";

/**
 * Browser-side helpers for the `/ledger` replay page: which topic to read, how to page through the
 * public mainnet mirror, and how to show tinybar amounts without rounding small costs to zero.
 * The P&L itself is `replayLedger` in @restaker/core.
 */

export const MIRROR_ORIGIN = "https://mainnet-public.mirrornode.hedera.com";
export const TOPIC_ID = /^0\.0\.[1-9]\d{0,18}$/;

export type TopicChoice =
  | { kind: "topic"; topicId: string; source: "query" | "env" }
  | { kind: "none" }
  | { kind: "invalid"; value: string };

/** A valid `?topic=` wins over NEXT_PUBLIC_LEDGER_TOPIC_ID; an invalid one is reported, not ignored. */
export function chooseTopic(query: string | undefined, env: string | undefined): TopicChoice {
  const q = query?.trim() ?? "";
  if (q !== "")
    return TOPIC_ID.test(q) ? { kind: "topic", topicId: q, source: "query" } : { kind: "invalid", value: q };
  const e = env?.trim() ?? "";
  if (e !== "")
    return TOPIC_ID.test(e) ? { kind: "topic", topicId: e, source: "env" } : { kind: "invalid", value: e };
  return { kind: "none" };
}

export function firstPageUrl(topicId: string): string {
  return `${MIRROR_ORIGIN}/api/v1/topics/${topicId}/messages?limit=100`;
}

/** Resolves the mirror's `links.next` (a path) against the mirror; refuses any other origin. */
export function nextPageUrl(next: unknown): string | null {
  if (typeof next !== "string" || next === "") return null;
  const url = new URL(next, MIRROR_ORIGIN);
  if (url.origin !== MIRROR_ORIGIN) throw new Error(`the mirror pointed to another host: ${url.origin}`);
  return url.toString();
}

export function hashscanTransactionUrl(consensusTimestamp: string): string {
  return `https://hashscan.io/mainnet/transaction/${consensusTimestamp}`;
}

export function hashscanTopicUrl(topicId: string): string {
  return `https://hashscan.io/mainnet/topic/${topicId}`;
}

export interface TopicPages {
  records: unknown[];
  pages: number;
  /** True when the page limit stopped the read before the mirror ran out of messages. */
  truncated: boolean;
}

type Fetch = (url: string, init?: { signal?: AbortSignal }) => Promise<Response>;

/** Reads every message of a topic, oldest first, following `links.next`. */
export async function fetchTopicMessages(
  topicId: string,
  options: { fetch?: Fetch; signal?: AbortSignal; maxPages?: number } = {},
): Promise<TopicPages> {
  const doFetch: Fetch = options.fetch ?? ((url, init) => fetch(url, init));
  const maxPages = options.maxPages ?? 1000;
  const records: unknown[] = [];
  let url: string | null = firstPageUrl(topicId);
  let pages = 0;
  while (url !== null) {
    if (pages >= maxPages) return { records, pages, truncated: true };
    const res = await doFetch(url, options.signal ? { signal: options.signal } : {});
    if (res.status === 404) throw new Error(`topic ${topicId} was not found on mainnet`);
    if (!res.ok) throw new Error(`the mirror answered HTTP ${res.status}`);
    const body = (await res.json()) as { messages?: unknown; links?: { next?: unknown } };
    if (!Array.isArray(body.messages)) throw new Error("the mirror response has no messages array");
    records.push(...(body.messages as unknown[]));
    pages += 1;
    url = body.messages.length === 0 ? null : nextPageUrl(body.links?.next);
  }
  return { records, pages, truncated: false };
}

const TINYBAR_PER_HBAR = 100_000_000n;

/** Exact HBAR from tinybar: whole part grouped by `hbar()`, then up to 8 decimals: "1,234.0016". */
export function hbarExact(tinybar: bigint): string {
  const abs = tinybar < 0n ? -tinybar : tinybar;
  const frac = (abs % TINYBAR_PER_HBAR).toString().padStart(8, "0").replace(/0+$/, "");
  return frac === "" ? hbar(tinybar.toString()) : `${hbar(tinybar.toString())}.${frac}`;
}

/** USD micros as dollars, exact: 25_000_000n → "$25.00", 1_500n → "$0.0015". */
export function usdMicros(micros: bigint): string {
  const abs = micros < 0n ? -micros : micros;
  const whole = (abs / 1_000_000n).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  const frac = (abs % 1_000_000n).toString().padStart(6, "0").replace(/0+$/, "").padEnd(2, "0");
  return `${micros < 0n ? "-" : ""}$${whole}.${frac}`;
}

/** Consensus timestamp "seconds.nanoseconds" as an ISO UTC time to the millisecond. */
export function consensusTime(ts: string): string {
  const [s = "0", ns = "0"] = ts.split(".");
  return new Date(Number(BigInt(s) * 1000n + BigInt(ns.padEnd(9, "0").slice(0, 3)))).toISOString();
}

const tb = (s: string) => `${hbarExact(BigInt(s))} HBAR`;

/** A one-line, human summary of a ledger message for the message table. */
export function describeLedgerMessage(m: LedgerMessage): string {
  switch (m.t) {
    case "algo":
      return `allocator ${m.algo}, code ${m.codeHash.slice(0, 12)}`;
    case "snapshot":
      return `R ${m.R}, T ${tb(m.T)}, b ${m.b}, ${m.nodes} nodes, sha ${m.sha.slice(0, 12)}…`;
    case "decision":
      return `${m.c}: node ${m.from} → ${m.to}, stake ${tb(m.b)}, gain ${tb(m.gainDay)}/day`;
    case "decision_set":
      return `${m.count} decisions, root ${m.root.slice(0, 12)}…`;
    case "move_executed":
      return `${m.c}: node ${m.from} → ${m.to}, tx ${m.tx}`;
    case "payout_trigger":
      return `${m.c}: ${m.reason}, tx ${m.tx}`;
    case "allowance":
      return `${m.c}: ${m.state}, cap ${tb(m.cap)}`;
    case "fee_assessed":
      return `${m.c}: fee ${tb(m.fee)} on extra ${tb(m.extra)} (periods ${m.pdFrom}–${m.pdTo}, rate ${m.rate})`;
    case "fee_collected":
      return `${m.c}: ${tb(m.fee)} for ${m.asm}, tx ${m.tx}`;
    case "cost":
      return `${m.kind}: ${m.cur === "tinybar" ? tb(m.amt) : `${usdMicros(BigInt(m.amt))} off-chain`}`;
    case "capital":
      return `${tb(m.amt)} from ${m.from} (${m.note})`;
    case "pnl_daily":
      return `rev ${tb(m.rev)}, cost ${tb(m.cost)}, net ${tb(m.net)}`;
    case "correction":
      return `corrects ${m.ref}: ${m.reason}, refund tx ${m.refundTx}`;
  }
}
