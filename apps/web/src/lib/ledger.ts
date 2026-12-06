import { DEFAULT_FEE_TERMS, type LedgerEntry, type LedgerMessage, merkleRoot } from "@restaker/core";
import { hbar } from "./format.ts";

/**
 * Browser-side helpers for the `/ledger` replay page: which topic to read, how to page through the
 * public mirror of the ledger's network (NEXT_PUBLIC_LEDGER_NETWORK, mainnet unless set to testnet), how to show tinybar amounts without rounding small costs to zero, how to
 * group the messages for display, and an independent check of every fee's snapshot basis.
 * The P&L itself is `replayLedger` in @restaker/core.
 */

/** The network the ledger topic lives on: mainnet, or testnet while the agent runs there. */
export const LEDGER_NETWORK: "mainnet" | "testnet" =
  process.env["NEXT_PUBLIC_LEDGER_NETWORK"]?.trim() === "testnet" ? "testnet" : "mainnet";
export const MIRROR_ORIGIN =
  LEDGER_NETWORK === "testnet"
    ? "https://testnet.mirrornode.hedera.com"
    : "https://mainnet-public.mirrornode.hedera.com";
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
  return `https://hashscan.io/${LEDGER_NETWORK}/transaction/${consensusTimestamp}`;
}

export function hashscanTopicUrl(topicId: string): string {
  return `https://hashscan.io/${LEDGER_NETWORK}/topic/${topicId}`;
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
    if (res.status === 404) throw new Error(`topic ${topicId} was not found on ${LEDGER_NETWORK}`);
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

type Msg<T extends LedgerMessage["t"]> = Extract<LedgerMessage, { t: T }>;

/** True for a holder published as a salted hash (`h:<hex>`). Shown as is: never resolved. */
export function isHashedHolder(holder: string): boolean {
  return holder.startsWith("h:");
}

/**
 * A transaction ID a message may leave out. `move_executed` omits it for a hashed holder, because a
 * transaction ID starts with the payer's account and would re-identify them.
 */
export function txText(holder: string, tx: string | undefined): string {
  if (tx !== undefined) return tx;
  return isHashedHolder(holder) ? "not published (hashed holder)" : "not published";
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
      return `${m.count} decisions (${m.algo}), Merkle root ${m.root.slice(0, 12)}…`;
    case "move_executed":
      return `${m.c}: node ${m.from} → ${m.to}, tx ${txText(m.c, m.tx)}`;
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
      return `corrects ${m.ref}: ${m.reason}, ${m.amt === undefined ? "no refund amount" : `refund ${tb(m.amt)}`}, refund tx ${m.refundTx}`;
  }
}

// ---------------------------------------------------------------------------------------------------
// Grouping for display. Only the first message of each id counts, as in the replay.
// ---------------------------------------------------------------------------------------------------

export interface Shown<T extends LedgerMessage["t"]> {
  sequence: number;
  message: Msg<T>;
}

/** How a period's decisions were published: one message each, or one `decision_set` root. */
export interface DecisionDay {
  period: number;
  individual: number;
  sets: Shown<"decision_set">[];
}

/** A fee assessment with what was pulled against it and what was refunded of that. */
export interface FeeRow extends Shown<"fee_assessed"> {
  collected: bigint;
  refunded: bigint;
}

export interface LedgerSections {
  decisionDays: DecisionDay[];
  moves: Shown<"move_executed">[];
  payoutTriggers: Shown<"payout_trigger">[];
  allowances: Shown<"allowance">[];
  fees: FeeRow[];
  collections: Shown<"fee_collected">[];
  corrections: Shown<"correction">[];
}

/**
 * The replay's counted messages grouped by what the page shows. A refund (`correction.amt`) is
 * attributed to an assessment when the correction refers to the assessment or to a collection of it.
 */
export function ledgerSections(entries: readonly LedgerEntry[]): LedgerSections {
  const out: LedgerSections = {
    decisionDays: [],
    moves: [],
    payoutTriggers: [],
    allowances: [],
    fees: [],
    collections: [],
    corrections: [],
  };
  const days = new Map<number, DecisionDay>();
  const day = (period: number): DecisionDay => {
    const d = days.get(period) ?? { period, individual: 0, sets: [] };
    days.set(period, d);
    return d;
  };
  for (const e of entries) {
    if (e.duplicateOf !== null) continue;
    const m = e.message;
    const sequence = e.sequence;
    switch (m.t) {
      case "decision":
        day(m.pd).individual += 1;
        break;
      case "decision_set":
        day(m.pd).sets.push({ sequence, message: m });
        break;
      case "move_executed":
        out.moves.push({ sequence, message: m });
        break;
      case "payout_trigger":
        out.payoutTriggers.push({ sequence, message: m });
        break;
      case "allowance":
        out.allowances.push({ sequence, message: m });
        break;
      case "fee_assessed":
        out.fees.push({ sequence, message: m, collected: 0n, refunded: 0n });
        break;
      case "fee_collected":
        out.collections.push({ sequence, message: m });
        break;
      case "correction":
        out.corrections.push({ sequence, message: m });
        break;
      default:
        break;
    }
  }
  out.decisionDays = [...days.values()].sort((a, b) => a.period - b.period);

  const fees = new Map(out.fees.map((f) => [f.message.id, f]));
  const assessmentOf = new Map<string, string>();
  for (const c of out.collections) {
    assessmentOf.set(c.message.id, c.message.asm);
    const f = fees.get(c.message.asm);
    if (f) f.collected += BigInt(c.message.fee);
  }
  for (const c of out.corrections) {
    if (c.message.amt === undefined) continue;
    const f = fees.get(assessmentOf.get(c.message.ref) ?? c.message.ref);
    if (f) f.refunded += BigInt(c.message.amt);
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------
// Fee basis check.
// ---------------------------------------------------------------------------------------------------

/**
 * Snapshot windows a `fee_assessed` message can rest on. The rate a node paid for period p is
 * published in the snapshot of p + 1, so an assessment of pdFrom..pdTo uses the snapshots of
 * pdFrom + 1 .. pdTo + 1 ("later"). The first assessment after a move also uses the snapshot of
 * pdFrom, the rates of the switch day it nets as `forfeitNet` ("first"). A non-zero forfeitNet means
 * the first; zero can be either (leaving a removed node forfeits nothing), so both are tried.
 * Messages that state their range (basisFrom..basisTo, inclusive) are checked against exactly that
 * window ("published"); the two guesses are only for messages without it.
 */
export interface BasisWindow {
  kind: "published" | "first" | "later";
  from: number;
  to: number;
}

export function feeBasisWindows(m: Msg<"fee_assessed">): BasisWindow[] {
  if (m.basisFrom !== undefined && m.basisTo !== undefined) {
    return [{ kind: "published", from: m.basisFrom, to: m.basisTo }];
  }
  const first: BasisWindow = { kind: "first", from: m.pdFrom, to: m.pdTo + 1 };
  const later: BasisWindow = { kind: "later", from: m.pdFrom + 1, to: m.pdTo + 1 };
  return BigInt(m.forfeitNet) === 0n ? [later, first] : [first];
}

export interface BasisWindowCheck extends BasisWindow {
  /** Periods in the window with no `snapshot` message on the topic. */
  missing: number[];
  /** Merkle root over the window's snapshot digests in period order; null when one is missing. */
  root: string | null;
}

export type FeeBasisStatus = "match" | "mismatch" | "missing" | "malformed";

export interface FeeBasisCheck {
  sequence: number;
  id: string;
  holder: string;
  pdFrom: number;
  pdTo: number;
  /** The published root (`basis[0]`), or null when the basis is not exactly one hash. */
  published: string | null;
  status: FeeBasisStatus;
  windows: BasisWindowCheck[];
  /** The window whose rebuilt root equals the published one. */
  matched: BasisWindowCheck | null;
  /** Periods that would decide the check but have no snapshot on the topic. */
  missing: number[];
  detail: string;
}

/** `sha` of the first counted `snapshot` message of each period. */
export function snapshotDigests(entries: readonly LedgerEntry[]): Map<number, string> {
  const out = new Map<number, string>();
  for (const e of entries) {
    if (e.duplicateOf !== null || e.message.t !== "snapshot") continue;
    if (!out.has(e.message.pd)) out.set(e.message.pd, e.message.sha);
  }
  return out;
}

function periodList(periods: readonly number[]): string {
  return periods.join(", ");
}

/** Checks one `fee_assessed` basis against the snapshot digests published on the topic. */
export async function checkFeeBasis(
  sequence: number,
  m: Msg<"fee_assessed">,
  digests: ReadonlyMap<number, string>,
): Promise<FeeBasisCheck> {
  const base = { sequence, id: m.id, holder: m.c, pdFrom: m.pdFrom, pdTo: m.pdTo };
  const malformed = (detail: string): FeeBasisCheck => ({
    ...base,
    published: m.basis.length === 1 ? (m.basis[0] ?? null) : null,
    status: "malformed",
    windows: [],
    matched: null,
    missing: [],
    detail,
  });
  const published = m.basis.length === 1 ? m.basis[0] : undefined;
  if (published === undefined)
    return malformed(`the basis carries ${m.basis.length} hashes; it should carry one Merkle root`);
  if (m.pdTo < m.pdFrom) return malformed(`pdTo ${m.pdTo} is before pdFrom ${m.pdFrom}`);
  const span = m.pdTo - m.pdFrom + 1;
  if (span > DEFAULT_FEE_TERMS.horizonDays)
    return malformed(
      `it covers ${span} periods, more than the ${DEFAULT_FEE_TERMS.horizonDays}-day fee horizon`,
    );

  const windows: BasisWindowCheck[] = [];
  for (const w of feeBasisWindows(m)) {
    const leaves: string[] = [];
    const missing: number[] = [];
    for (let p = w.from; p <= w.to; p++) {
      const sha = digests.get(p);
      if (sha === undefined) missing.push(p);
      else leaves.push(sha);
    }
    windows.push({ ...w, missing, root: missing.length === 0 ? await merkleRoot(leaves) : null });
  }

  const matched = windows.find((w) => w.root === published) ?? null;
  if (matched) {
    const n = matched.to - matched.from + 1;
    return {
      ...base,
      published,
      status: "match",
      windows,
      matched,
      missing: [],
      detail: `rebuilt from the ${n} snapshot digest(s) of periods ${matched.from}–${matched.to}`,
    };
  }
  const missing = [...new Set(windows.flatMap((w) => w.missing))].sort((a, b) => a - b);
  if (missing.length > 0) {
    return {
      ...base,
      published,
      status: "missing",
      windows,
      matched: null,
      missing,
      detail: `the topic has no snapshot for period(s) ${periodList(missing)}, so the root cannot be rebuilt`,
    };
  }
  return {
    ...base,
    published,
    status: "mismatch",
    windows,
    matched: null,
    missing: [],
    detail: `no window of the topic's snapshots gives the published root: ${windows
      .map((w) => `periods ${w.from}–${w.to} give ${(w.root ?? "").slice(0, 12)}…`)
      .join("; ")}`,
  };
}

/**
 * Rebuilds the basis root of every counted `fee_assessed` message from the `snapshot` messages on
 * the same topic. Pure apart from Web Crypto (SHA-256), which browsers expose only on HTTPS.
 */
export async function checkFeeBases(entries: readonly LedgerEntry[]): Promise<FeeBasisCheck[]> {
  const digests = snapshotDigests(entries);
  const out: FeeBasisCheck[] = [];
  for (const e of entries) {
    if (e.duplicateOf !== null || e.message.t !== "fee_assessed") continue;
    out.push(await checkFeeBasis(e.sequence, e.message, digests));
  }
  return out;
}
