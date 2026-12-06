import { z } from "zod";
import { base64ToBytes } from "../base64.ts";
import { type LedgerMessage, LedgerMessageSchema, MAX_MESSAGE_BYTES } from "./messages.ts";

/**
 * Ledger replay (build plan Phase 3 task A3, Section 4.3): turns the mirror's topic-message records
 * (`/api/v1/topics/{id}/messages` items) back into schema-checked ledger messages and recomputes the
 * P&L from them, so anyone can check the books without trusting Restaker. Pure: no I/O, so the same
 * code runs in the browser on `/ledger` and in tests.
 *
 * Every record ends up either accepted or rejected with a reason; nothing is dropped silently.
 * Money is integer tinybar (bigint). Off-chain costs in USD micros are summed apart and never
 * converted, because the topic carries no exchange rate.
 */

/** One item of the mirror's `messages` array. Unknown fields are stripped. */
export const TopicMessageRecordSchema = z.object({
  consensus_timestamp: z.string().regex(/^\d+\.\d{9}$/, "seconds.nanoseconds"),
  sequence_number: z.number().int().positive(),
  message: z.string(),
  running_hash: z.string(),
  payer_account_id: z.string().nullish(),
  chunk_info: z.object({ number: z.number().int(), total: z.number().int() }).nullish(),
});
export type TopicMessageRecord = z.infer<typeof TopicMessageRecordSchema>;

export type LedgerCostKind = Extract<LedgerMessage, { t: "cost" }>["kind"];

export interface LedgerEntry {
  sequence: number;
  consensusTimestamp: string;
  payer: string | null;
  runningHash: string;
  bytes: number;
  message: LedgerMessage;
  /** Sequence number of the first message with the same `id`; such a repeat is not counted again. */
  duplicateOf: number | null;
}

export interface RejectedLedgerRecord {
  sequence: number | null;
  consensusTimestamp: string | null;
  reason: string;
  /** The decoded text, cut to 300 characters, when the bytes were valid UTF-8. */
  text: string | null;
}

/** Missing sequence numbers, inclusive. */
export interface SequenceGap {
  from: number;
  to: number;
}

export interface LedgerWarning {
  sequence: number;
  text: string;
}

export interface LedgerCostAmount {
  tinybar: bigint;
  usdMicros: bigint;
}

export interface LedgerPnl {
  /** Builder funding (`capital`). Kept out of revenue and out of `net`. */
  capitalIn: bigint;
  costs: LedgerCostAmount & { byKind: Partial<Record<LedgerCostKind, LedgerCostAmount>> };
  feesAssessed: bigint;
  /**
   * Revenue: fees actually pulled (`fee_collected.fee`) minus refunds (`correction.amt`), each in its
   * own period, as in ledger/pnl.ts (`pnl_daily.rev`).
   */
  feesCollected: bigint;
  /** Tinybar refunded to holders (`correction.amt`), already subtracted from `feesCollected`. */
  refunds: bigint;
  /** feesCollected − tinybar costs. USD-micro costs are reported apart, not converted. */
  net: bigint;
}

export interface LedgerPeriodPnl extends LedgerPnl {
  period: number;
  cumulative: { feesCollected: bigint; costsTinybar: bigint; net: bigint };
}

type PnlField = "rev" | "cost" | "net" | "cumRev" | "cumCost";

/** A published `pnl_daily` next to the replay's own figures for the same period. */
export interface PnlDailyCheck {
  sequence: number;
  period: number;
  reported: Record<PnlField, bigint>;
  recomputed: Record<PnlField, bigint>;
  /** Fields whose reported value differs from the recomputed one. Empty means the message checks out. */
  differs: PnlField[];
}

export interface LedgerReplay {
  /** Accepted messages in sequence order, repeats included (marked by `duplicateOf`). */
  entries: LedgerEntry[];
  rejected: RejectedLedgerRecord[];
  gaps: SequenceGap[];
  warnings: LedgerWarning[];
  /** Highest sequence number seen, or null for an empty topic. */
  lastSequence: number | null;
  /** One row per period that has a capital, cost or fee message, oldest first. */
  periods: LedgerPeriodPnl[];
  total: LedgerPnl & { outstanding: bigint };
  pnlChecks: PnlDailyCheck[];
}

const utf8 = new TextDecoder("utf-8", { fatal: true });

function zodReason(error: z.ZodError): string {
  return error.issues
    .map((i) => (i.path.length > 0 ? `${i.path.map(String).join(".")}: ${i.message}` : i.message))
    .join("; ");
}

function errorText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

type Decoded =
  { ok: true; message: LedgerMessage; bytes: number } | { ok: false; reason: string; text: string | null };

/** Decodes one base64 topic message into a ledger message, or says why it is not one. */
export function decodeTopicMessage(base64: string): Decoded {
  let bytes: Uint8Array;
  try {
    bytes = base64ToBytes(base64);
  } catch {
    return { ok: false, reason: "the message is not valid base64", text: null };
  }
  let text: string;
  try {
    text = utf8.decode(bytes);
  } catch {
    return { ok: false, reason: "the message is not valid UTF-8", text: null };
  }
  const shown = text.length > 300 ? `${text.slice(0, 300)}…` : text;
  if (bytes.length >= MAX_MESSAGE_BYTES) {
    return {
      ok: false,
      reason: `the message is ${bytes.length} bytes; schema v1 messages are under ${MAX_MESSAGE_BYTES}`,
      text: shown,
    };
  }
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch (e) {
    return { ok: false, reason: `the message is not JSON (${errorText(e)})`, text: shown };
  }
  const parsed = LedgerMessageSchema.safeParse(json);
  if (!parsed.success) {
    return { ok: false, reason: `not a ledger v1 message: ${zodReason(parsed.error)}`, text: shown };
  }
  return { ok: true, message: parsed.data, bytes: bytes.length };
}

function emptyPnl(): LedgerPnl {
  return {
    capitalIn: 0n,
    costs: { tinybar: 0n, usdMicros: 0n, byKind: {} },
    feesAssessed: 0n,
    feesCollected: 0n,
    refunds: 0n,
    net: 0n,
  };
}

/** Adds one message to a P&L; returns false for message types that carry no money. */
function addToPnl(pnl: LedgerPnl, m: LedgerMessage): boolean {
  switch (m.t) {
    case "capital":
      pnl.capitalIn += BigInt(m.amt);
      return true;
    case "cost": {
      const amt = BigInt(m.amt);
      const kind = pnl.costs.byKind[m.kind] ?? { tinybar: 0n, usdMicros: 0n };
      if (m.cur === "tinybar") {
        pnl.costs.tinybar += amt;
        kind.tinybar += amt;
      } else {
        pnl.costs.usdMicros += amt;
        kind.usdMicros += amt;
      }
      pnl.costs.byKind[m.kind] = kind;
      break;
    }
    case "fee_assessed":
      pnl.feesAssessed += BigInt(m.fee);
      return true;
    case "fee_collected":
      pnl.feesCollected += BigInt(m.fee);
      break;
    case "correction": {
      // A refund reduces revenue in the correction's own period; without `amt` nothing moved.
      if (m.amt === undefined) return false;
      const refund = BigInt(m.amt);
      pnl.refunds += refund;
      pnl.feesCollected -= refund;
      break;
    }
    default:
      return false;
  }
  pnl.net = pnl.feesCollected - pnl.costs.tinybar;
  return true;
}

function negativeAmount(m: LedgerMessage): string | null {
  const amount =
    m.t === "capital" || m.t === "cost" || m.t === "correction"
      ? (m.amt ?? null)
      : m.t === "fee_assessed" || m.t === "fee_collected"
        ? m.fee
        : null;
  return amount !== null && BigInt(amount) < 0n ? amount : null;
}

/** Compares two mirror consensus timestamps ("seconds.nanoseconds", fixed nine-digit fraction). */
function timestampAfter(a: string, b: string): boolean {
  const [as = "0", an = "0"] = a.split(".");
  const [bs = "0", bn = "0"] = b.split(".");
  const sa = BigInt(as);
  const sb = BigInt(bs);
  return sa === sb ? BigInt(an) > BigInt(bn) : sa > sb;
}

/**
 * Replays a ledger topic: validates the records, checks the sequence for gaps and repeats, decodes
 * every message and recomputes the P&L per period and in total. Input order does not matter.
 */
export function replayLedger(records: readonly unknown[]): LedgerReplay {
  const rejected: RejectedLedgerRecord[] = [];
  const warnings: LedgerWarning[] = [];
  const valid: TopicMessageRecord[] = [];

  for (const raw of records) {
    const r = TopicMessageRecordSchema.safeParse(raw);
    if (r.success) {
      valid.push(r.data);
      continue;
    }
    const obj = (typeof raw === "object" && raw !== null ? raw : {}) as Record<string, unknown>;
    const seq = obj["sequence_number"];
    const ts = obj["consensus_timestamp"];
    rejected.push({
      sequence: typeof seq === "number" && Number.isSafeInteger(seq) ? seq : null,
      consensusTimestamp: typeof ts === "string" ? ts : null,
      reason: `not a mirror topic-message record: ${zodReason(r.error)}`,
      text: null,
    });
  }

  valid.sort((a, b) => a.sequence_number - b.sequence_number);

  const entries: LedgerEntry[] = [];
  const firstById = new Map<string, LedgerEntry>();
  const seen = new Set<number>();
  let previous: TopicMessageRecord | null = null;
  for (const rec of valid) {
    const seq = rec.sequence_number;
    if (seen.has(seq)) {
      rejected.push({
        sequence: seq,
        consensusTimestamp: rec.consensus_timestamp,
        reason: `sequence number ${seq} appears more than once in the mirror response`,
        text: null,
      });
      continue;
    }
    seen.add(seq);
    if (previous !== null && !timestampAfter(rec.consensus_timestamp, previous.consensus_timestamp)) {
      warnings.push({
        sequence: seq,
        text: `consensus timestamp ${rec.consensus_timestamp} is not after that of sequence ${previous.sequence_number}`,
      });
    }
    previous = rec;

    if (rec.chunk_info && rec.chunk_info.total > 1) {
      rejected.push({
        sequence: seq,
        consensusTimestamp: rec.consensus_timestamp,
        reason: `chunk ${rec.chunk_info.number} of ${rec.chunk_info.total}; schema v1 messages are never chunked`,
        text: null,
      });
      continue;
    }
    const d = decodeTopicMessage(rec.message);
    if (!d.ok) {
      rejected.push({
        sequence: seq,
        consensusTimestamp: rec.consensus_timestamp,
        reason: d.reason,
        text: d.text,
      });
      continue;
    }
    const first = firstById.get(d.message.id);
    const entry: LedgerEntry = {
      sequence: seq,
      consensusTimestamp: rec.consensus_timestamp,
      payer: rec.payer_account_id ?? null,
      runningHash: rec.running_hash,
      bytes: d.bytes,
      message: d.message,
      duplicateOf: first ? first.sequence : null,
    };
    entries.push(entry);
    if (first) {
      const same = JSON.stringify(first.message) === JSON.stringify(d.message);
      warnings.push({
        sequence: seq,
        text: `repeats message id "${d.message.id}" first published at sequence ${first.sequence}${same ? "" : " with different content"}; only the first is counted`,
      });
    } else {
      firstById.set(d.message.id, entry);
    }
  }

  rejected.sort((a, b) => (a.sequence ?? Number.MAX_SAFE_INTEGER) - (b.sequence ?? Number.MAX_SAFE_INTEGER));

  // Gaps: the topic starts at sequence 1, so anything missing below the first record is a gap too.
  const gaps: SequenceGap[] = [];
  let expected = 1;
  for (const seq of [...seen].sort((a, b) => a - b)) {
    if (seq > expected) gaps.push({ from: expected, to: seq - 1 });
    expected = seq + 1;
  }
  const lastSequence = seen.size > 0 ? expected - 1 : null;

  // P&L, counting each message id once.
  const counted = entries.filter((e) => e.duplicateOf === null);
  const total = emptyPnl();
  const byPeriod = new Map<number, LedgerPnl>();
  const assessments = new Map<string, { entry: LedgerEntry; collected: bigint }>();
  for (const e of counted) {
    const m = e.message;
    const neg = negativeAmount(m);
    if (neg !== null)
      warnings.push({ sequence: e.sequence, text: `${m.t} "${m.id}" has a negative amount ${neg}` });
    const period = byPeriod.get(m.pd) ?? emptyPnl();
    if (addToPnl(period, m)) {
      addToPnl(total, m);
      byPeriod.set(m.pd, period);
    }
    if (m.t === "fee_assessed") assessments.set(m.id, { entry: e, collected: 0n });
  }
  for (const e of counted) {
    const m = e.message;
    if (m.t === "fee_collected") {
      const a = assessments.get(m.asm);
      if (!a) {
        warnings.push({
          sequence: e.sequence,
          text: `fee_collected "${m.id}" cites assessment "${m.asm}", which is not on the topic`,
        });
        continue;
      }
      const am = a.entry.message;
      if (am.t === "fee_assessed" && am.c !== m.c) {
        warnings.push({
          sequence: e.sequence,
          text: `fee_collected "${m.id}" is from ${m.c}, but assessment "${m.asm}" is for ${am.c}`,
        });
      }
      a.collected += BigInt(m.fee);
    } else if (m.t === "correction" && !firstById.has(m.ref)) {
      warnings.push({
        sequence: e.sequence,
        text: `correction "${m.id}" refers to "${m.ref}", which is not on the topic`,
      });
    }
  }
  for (const [id, a] of assessments) {
    const am = a.entry.message;
    if (am.t === "fee_assessed" && a.collected > BigInt(am.fee)) {
      warnings.push({
        sequence: a.entry.sequence,
        text: `assessment "${id}" was for ${am.fee} tinybar, but ${a.collected} was collected against it`,
      });
    }
  }
  warnings.sort((a, b) => a.sequence - b.sequence);

  const periods: LedgerPeriodPnl[] = [];
  const cum = { feesCollected: 0n, costsTinybar: 0n, net: 0n };
  for (const period of [...byPeriod.keys()].sort((a, b) => a - b)) {
    const p = byPeriod.get(period) ?? emptyPnl();
    cum.feesCollected += p.feesCollected;
    cum.costsTinybar += p.costs.tinybar;
    cum.net = cum.feesCollected - cum.costsTinybar;
    periods.push({ period, ...p, cumulative: { ...cum } });
  }

  const pnlChecks: PnlDailyCheck[] = [];
  for (const e of counted) {
    const m = e.message;
    if (m.t !== "pnl_daily") continue;
    const p = byPeriod.get(m.pd) ?? emptyPnl();
    let cumRev = 0n;
    let cumCost = 0n;
    for (const row of periods) {
      if (row.period > m.pd) break;
      cumRev = row.cumulative.feesCollected;
      cumCost = row.cumulative.costsTinybar;
    }
    const reported: Record<PnlField, bigint> = {
      rev: BigInt(m.rev),
      cost: BigInt(m.cost),
      net: BigInt(m.net),
      cumRev: BigInt(m.cumRev),
      cumCost: BigInt(m.cumCost),
    };
    const recomputed: Record<PnlField, bigint> = {
      rev: p.feesCollected,
      cost: p.costs.tinybar,
      net: p.net,
      cumRev,
      cumCost,
    };
    const fields: PnlField[] = ["rev", "cost", "net", "cumRev", "cumCost"];
    const differs = fields.filter((f) => reported[f] !== recomputed[f]);
    pnlChecks.push({ sequence: e.sequence, period: m.pd, reported, recomputed, differs });
  }

  return {
    entries,
    rejected,
    gaps,
    warnings,
    lastSequence,
    periods,
    // Outstanding compares with what was pulled; a refund does not put the fee back on the books.
    total: { ...total, outstanding: total.feesAssessed - (total.feesCollected + total.refunds) },
    pnlChecks,
  };
}
