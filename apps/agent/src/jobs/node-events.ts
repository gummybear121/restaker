import type { NodeEvent } from "@restaker/core";
import {
  mirrorTimestampSeconds,
  nodeEventsFromArchive,
  periodOf,
  periodStartSeconds,
  rawNodeEntries,
  stringifyMirrorJson,
  TINYBARS_PER_HBAR,
} from "@restaker/core";
import type { Db, NodeEventInput, RecordNodeEventsResult } from "@restaker/db";
import { recordNodeEvents } from "@restaker/db";
import type { Mirror } from "@restaker/hedera";
import { z } from "zod";
import type { FileArchive } from "../archive/file-archive.ts";

/**
 * Node-event watcher (build plan Phase 2 task I; `node-events` hourly at :10 in Section 4.5, and after
 * each daily snapshot). Two sources, both stored idempotently in `node_events`:
 *
 * 1. The archive: core's nodeEventsFromArchive diffs the raw /network/nodes entries of the latest
 *    archived period against the period before (created, absent, identity fields updated), plus a
 *    stake-collapse check on `stake` and `stake_rewarded` that core does not do.
 * 2. The mirror's NODECREATE / NODEUPDATE / NODEDELETE feed. The list endpoint has entity_id null for
 *    node transactions (core node-events.ts), so the target node_id is read from the transaction bytes
 *    (a few protobuf fields; no SDK). NODECREATE carries no node_id: it is reported, not stored, and the
 *    next snapshot diff records the new node.
 *
 * Signals that a node may be leaving (absent, a NODEDELETE, a NODEUPDATE of ownership, endpoints,
 * decline_reward, description or memo, a stake collapse) open a SUGGESTED leaving flag. Nothing here
 * sets the flag: an operator confirms or rejects it (ops-store.ts confirmLeaving / rejectLeaving).
 */

export const NODE_EVENTS_ACTOR = "agent:node-events";

/** Identity fields whose change suggests a node may be leaving (key and certificate rotations do not). */
export const LEAVING_SIGNAL_FIELDS = [
  "node_account_id",
  "admin_key",
  "service_endpoints",
  "decline_reward",
  "description",
  "memo",
] as const;

/** A day-over-day fall of `stake` or `stake_rewarded` that suggests holders are leaving a node. */
export interface StakeDropRule {
  /** Minimum fall, basis points of the previous value (5000 = halved or worse). */
  minDropBps: bigint;
  /** Ignore nodes whose previous value was below this, tinybar. */
  minBefore: bigint;
}

export const DEFAULT_STAKE_DROP: StakeDropRule = {
  minDropBps: 5_000n,
  minBefore: 1_000_000n * TINYBARS_PER_HBAR,
};

const STAKE_FIELDS = ["stake", "stake_rewarded"] as const;

/** Mirror values as JSON (bigints above 2^53 become strings), for the jsonb `detail` column. */
function jsonSafe(v: unknown): unknown {
  if (typeof v === "bigint") return Number.isSafeInteger(Number(v)) ? Number(v) : v.toString();
  if (Array.isArray(v)) return v.map(jsonSafe);
  if (v && typeof v === "object") {
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, jsonSafe(x)]));
  }
  return v ?? null;
}

const show = (v: unknown) => stringifyMirrorJson(v ?? null);
const hbar = (t: bigint) => (t / TINYBARS_PER_HBAR).toLocaleString("en-US");

function updateReason(fields: readonly string[], b: Record<string, unknown>, a: Record<string, unknown>) {
  const parts = fields.map((f) => {
    if (f === "service_endpoints" && Array.isArray(a[f]) && a[f].length === 0)
      return "service_endpoints emptied";
    if (f === "admin_key") return "admin_key replaced";
    if (f === "service_endpoints") return "service_endpoints changed";
    return `${f} ${show(b[f])} → ${show(a[f])}`;
  });
  return `NODEUPDATE: ${parts.join("; ")}`;
}

/** The stake fields of one node that fell by at least the rule, with before and after. */
function stakeDrops(b: Record<string, unknown>, a: Record<string, unknown>, rule: StakeDropRule) {
  const out: { field: string; before: bigint; after: bigint }[] = [];
  for (const field of STAKE_FIELDS) {
    const before = b[field];
    const after = a[field];
    if (typeof before !== "bigint" || typeof after !== "bigint") continue;
    if (before < rule.minBefore || after >= before) continue;
    if ((before - after) * 10_000n >= before * rule.minDropBps) out.push({ field, before, after });
  }
  return out;
}

/**
 * Events between two consecutive archived periods: core's identity diff plus stake collapses, each with
 * its event key and, for leaving signals, the suggestion reason. Ascending node_id.
 */
export function archiveNodeEvents(
  prev: { period: number; nodePages: readonly string[] },
  cur: { period: number; nodePages: readonly string[] },
  rule: StakeDropRule = DEFAULT_STAKE_DROP,
): NodeEventInput[] {
  if (cur.period !== prev.period + 1)
    throw new Error(`periods ${prev.period} and ${cur.period} are not consecutive`);
  const before = rawNodeEntries(prev.nodePages);
  const after = rawNodeEntries(cur.nodePages);
  const p = cur.period;
  const key = (nodeId: number, signal: string) => `archive:${p}:${nodeId}:${signal}`;
  const out: NodeEventInput[] = [];
  const core: NodeEvent[] = nodeEventsFromArchive([prev, cur]);
  for (const e of core) {
    const b = before.get(e.nodeId) ?? {};
    const a = after.get(e.nodeId) ?? {};
    if (e.kind === "created") {
      out.push({
        eventKey: key(e.nodeId, "created"),
        nodeId: e.nodeId,
        kind: "create",
        pd: p,
        source: "archive",
        fields: [],
        detail: { node_account_id: jsonSafe(a["node_account_id"]), description: jsonSafe(a["description"]) },
      });
    } else if (e.kind === "deleted") {
      out.push({
        eventKey: key(e.nodeId, "deleted"),
        nodeId: e.nodeId,
        kind: "absent",
        pd: p,
        source: "archive",
        fields: [],
        detail: { node_account_id: jsonSafe(b["node_account_id"]), description: jsonSafe(b["description"]) },
        suggestLeaving: `absent from the period ${p} snapshot (removed from the address book, or not reported)`,
      });
    } else {
      const signals = e.fields.filter((f) => (LEAVING_SIGNAL_FIELDS as readonly string[]).includes(f));
      // Keys and certificates are long and say nothing on their own: record that they changed only.
      const detail = Object.fromEntries(
        e.fields.map((f) =>
          f === "admin_key" || f === "public_key" || f === "node_cert_hash"
            ? [f, "changed"]
            : [f, { before: jsonSafe(b[f]), after: jsonSafe(a[f]) }],
        ),
      );
      out.push({
        eventKey: key(e.nodeId, "updated"),
        nodeId: e.nodeId,
        kind: "update",
        pd: p,
        source: "archive",
        fields: e.fields,
        detail,
        suggestLeaving: signals.length > 0 ? updateReason(signals, b, a) : null,
      });
    }
  }
  for (const [nodeId, a] of after) {
    const b = before.get(nodeId);
    if (!b) continue;
    const drops = stakeDrops(b, a, rule);
    if (drops.length === 0) continue;
    out.push({
      eventKey: key(nodeId, "stake-drop"),
      nodeId,
      kind: "update",
      pd: p,
      source: "archive",
      fields: drops.map((d) => d.field),
      detail: Object.fromEntries(
        drops.map((d) => [d.field, { before: d.before.toString(), after: d.after.toString() }]),
      ),
      suggestLeaving: drops
        .map(
          (d) =>
            `${d.field} fell ${((d.before - d.after) * 100n) / d.before}% in one period ` +
            `(${hbar(d.before)} → ${hbar(d.after)} HBAR)`,
        )
        .join("; "),
    });
  }
  return out.sort((x, y) => x.nodeId - y.nodeId || x.eventKey.localeCompare(y.eventKey));
}

// ---------------------------------------------------------------------------------------------------
// Mirror transaction feed
// ---------------------------------------------------------------------------------------------------

export const NODE_TX_TYPES = ["NODECREATE", "NODEUPDATE", "NODEDELETE"] as const;
export type NodeTxType = (typeof NODE_TX_TYPES)[number];

/** Successful node transactions of one type with from ≤ consensus time < to (unix seconds). */
export function nodeTransactionsPath(type: NodeTxType, fromS: number, toS: number): string {
  return (
    `/api/v1/transactions?transactiontype=${type}&result=success&order=asc&limit=100` +
    `&timestamp=gte:${fromS}.000000000&timestamp=lt:${toS}.000000000`
  );
}

/** Minimal protobuf reader: (field number, wire type, value) of one message. */
function* protoFields(buf: Uint8Array): Generator<[number, number, bigint | Uint8Array]> {
  let i = 0;
  const varint = (): bigint => {
    let r = 0n;
    for (let shift = 0n; ; shift += 7n) {
      if (i >= buf.length || shift > 63n) throw new Error("bad protobuf varint");
      const b = buf[i++] ?? 0;
      r |= BigInt(b & 0x7f) << shift;
      if ((b & 0x80) === 0) return r;
    }
  };
  while (i < buf.length) {
    const tag = Number(varint());
    const field = tag >>> 3;
    const wire = tag & 7;
    if (wire === 0) yield [field, wire, varint()];
    else if (wire === 2) {
      const len = Number(varint());
      if (i + len > buf.length) throw new Error("bad protobuf length");
      yield [field, wire, buf.subarray(i, i + len)];
      i += len;
    } else if (wire === 1) i += 8;
    else if (wire === 5) i += 4;
    else throw new Error(`unsupported protobuf wire type ${wire}`);
  }
}

function protoField(buf: Uint8Array, field: number): bigint | Uint8Array | undefined {
  for (const [f, , v] of protoFields(buf)) if (f === field) return v;
  return undefined;
}

const bytesField = (buf: Uint8Array, field: number) => {
  const v = protoField(buf, field);
  return v instanceof Uint8Array ? v : undefined;
};

/** NodeUpdateTransactionBody field names (HAPI node_update.proto). */
const NODE_UPDATE_FIELDS: Record<number, string> = {
  2: "account_id",
  3: "description",
  4: "gossip_endpoint",
  5: "service_endpoint",
  6: "gossip_ca_certificate",
  7: "grpc_certificate_hash",
  8: "admin_key",
  9: "decline_reward",
  10: "grpc_proxy_endpoint",
  11: "associated_registered_node_list",
};

export interface DecodedNodeTx {
  kind: "create" | "update" | "delete";
  /** Target node; null for a NODECREATE (the network assigns it). */
  nodeId: number | null;
  /** NODEUPDATE: the fields the transaction sets. */
  fields: string[];
}

/**
 * Reads the node transaction body out of the mirror's base64 `bytes`: Transaction (5 signed bytes, or
 * the deprecated 4 body bytes) → SignedTransaction (1 body bytes) → TransactionBody (54 nodeCreate,
 * 55 nodeUpdate, 56 nodeDelete) → node_id (field 1). Null when it is not a node transaction.
 */
export function decodeNodeTransaction(base64: string): DecodedNodeTx | null {
  const tx = Buffer.from(base64, "base64");
  const signed = bytesField(tx, 5);
  const body = signed ? bytesField(signed, 1) : bytesField(tx, 4);
  if (!body) return null;
  for (const [f, w, v] of protoFields(body)) {
    if (w !== 2 || !(v instanceof Uint8Array) || f < 54 || f > 56) continue;
    if (f === 54) return { kind: "create", nodeId: null, fields: [] };
    const id = protoField(v, 1);
    const nodeId = typeof id === "bigint" ? Number(id) : 0; // proto3 omits a zero node_id
    if (f === 56) return { kind: "delete", nodeId, fields: [] };
    const fields: string[] = [];
    for (const [uf] of protoFields(v)) {
      const name = NODE_UPDATE_FIELDS[uf] ?? (uf === 1 ? null : `field_${uf}`);
      if (name && !fields.includes(name)) fields.push(name);
    }
    return { kind: "update", nodeId, fields };
  }
  return null;
}

const NodeTxPage = z.object({
  transactions: z.array(
    z.object({
      consensus_timestamp: z.string(),
      transaction_id: z.string(),
      name: z.string(),
      result: z.string(),
      bytes: z.string().nullable(),
    }),
  ),
});

export interface UnattributedNodeTx {
  type: NodeTxType;
  transactionId: string;
  consensusTimestamp: string;
  /** Why it was not stored. */
  note: string;
}

export interface MirrorNodeEvents {
  events: NodeEventInput[];
  unattributed: UnattributedNodeTx[];
}

/**
 * Node transactions from the mirror with from ≤ consensus time < to, as node events keyed on their
 * consensus timestamp. A NODEDELETE suggests leaving; a NODEUPDATE is recorded only (the snapshot diff
 * shows what it changed and decides on a suggestion).
 */
export async function mirrorNodeEvents(
  mirror: Pick<Mirror, "getAllPages">,
  fromS: number,
  toS: number,
): Promise<MirrorNodeEvents> {
  const out: MirrorNodeEvents = { events: [], unattributed: [] };
  for (const type of NODE_TX_TYPES) {
    for (const page of await mirror.getAllPages(nodeTransactionsPath(type, fromS, toS))) {
      for (const t of NodeTxPage.parse(JSON.parse(page.text)).transactions) {
        if (t.result !== "SUCCESS") continue;
        const base = { type, transactionId: t.transaction_id, consensusTimestamp: t.consensus_timestamp };
        const tx = t.bytes ? decodeNodeTransaction(t.bytes) : null;
        if (!tx || tx.nodeId === null) {
          out.unattributed.push({
            ...base,
            note: !t.bytes
              ? "no transaction bytes (scheduled?)"
              : tx
                ? "NODECREATE: the node id is assigned by the network; the next snapshot diff records it"
                : "bytes are not a node transaction",
          });
          continue;
        }
        out.events.push({
          eventKey: `mirror:${t.consensus_timestamp}`,
          nodeId: tx.nodeId,
          kind: tx.kind,
          pd: periodOf(mirrorTimestampSeconds(t.consensus_timestamp)),
          source: "mirror",
          fields: tx.fields,
          detail: { transactionId: t.transaction_id, consensusTimestamp: t.consensus_timestamp },
          sourceUrl: page.url,
          suggestLeaving:
            tx.kind === "delete" ? `NODEDELETE ${t.transaction_id} at ${t.consensus_timestamp}` : null,
        });
      }
    }
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------
// The job
// ---------------------------------------------------------------------------------------------------

export interface NodeEventStore {
  record(
    events: readonly NodeEventInput[],
    opts: { actor: string; now: Date },
  ): Promise<RecordNodeEventsResult>;
}

export function dbNodeEventStore(db: Db): NodeEventStore {
  return { record: (events, opts) => recordNodeEvents(db, events, opts) };
}

export interface NodeEventsDeps {
  archive: FileArchive;
  store: NodeEventStore;
  /** The mirror feed is read only when given. */
  mirror?: Pick<Mirror, "getAllPages">;
}

export interface NodeEventsOptions {
  /** The period to diff against the one before. Default: the latest archived period. */
  period?: number;
  now?: Date;
  actor?: string;
  stakeDrop?: StakeDropRule;
}

export interface NodeEventsSummary {
  period: number;
  archive: { status: "ok" | "skipped"; detail: string; events: NodeEventInput[] };
  mirror: {
    status: "ok" | "skipped" | "failed";
    detail: string;
    events: NodeEventInput[];
    unattributed: UnattributedNodeTx[];
  };
  stored: RecordNodeEventsResult;
}

/** Raw /network/nodes page texts of an archived period, in page order. */
export function archivedNodePages(archive: FileArchive, period: number): string[] {
  return archive
    .manifest(period)
    .files.filter((f) => f.role === "snapshot" && /^network-nodes-\d+\.json$/.test(f.file))
    .map((f) => f.file)
    .sort((a, b) => Number(/\d+/.exec(a)?.[0]) - Number(/\d+/.exec(b)?.[0]))
    .map((f) => archive.readFile(period, f));
}

/**
 * Diffs the archived period against the one before, reads the mirror's node transactions from the start
 * of the period before up to the end of this one, and stores every event (and leaving suggestion) in one
 * transaction. Idempotent: re-runs and the hourly schedule store nothing twice. A mirror failure does not
 * stop the archive events from being stored; it is reported as `mirror.status = "failed"`.
 */
export async function runNodeEventsJob(
  deps: NodeEventsDeps,
  opts: NodeEventsOptions = {},
): Promise<NodeEventsSummary> {
  const now = opts.now ?? new Date();
  const period = opts.period ?? deps.archive.periods().at(-1) ?? periodOf(now.getTime() / 1000);

  let archive: NodeEventsSummary["archive"];
  if (!deps.archive.has(period)) {
    archive = { status: "skipped", detail: `period ${period} is not archived`, events: [] };
  } else if (!deps.archive.has(period - 1)) {
    archive = {
      status: "skipped",
      detail: `needs period ${period - 1} to diff period ${period}`,
      events: [],
    };
  } else {
    const events = archiveNodeEvents(
      { period: period - 1, nodePages: archivedNodePages(deps.archive, period - 1) },
      { period, nodePages: archivedNodePages(deps.archive, period) },
      opts.stakeDrop,
    );
    archive = { status: "ok", detail: `period ${period - 1}→${period}: ${events.length} event(s)`, events };
  }

  let mirror: NodeEventsSummary["mirror"];
  if (!deps.mirror) {
    mirror = { status: "skipped", detail: "no mirror given", events: [], unattributed: [] };
  } else {
    const from = periodStartSeconds(period - 1);
    const to = periodStartSeconds(period + 1);
    try {
      const r = await mirrorNodeEvents(deps.mirror, from, to);
      mirror = {
        status: "ok",
        detail: `periods ${period - 1}–${period}: ${r.events.length} node transaction(s), ${r.unattributed.length} unattributed`,
        ...r,
      };
    } catch (err) {
      mirror = { status: "failed", detail: String(err), events: [], unattributed: [] };
    }
  }

  const stored = await deps.store.record([...archive.events, ...mirror.events], {
    actor: opts.actor ?? NODE_EVENTS_ACTOR,
    now,
  });
  return { period, archive, mirror, stored };
}

/** One-line-per-item text summary for the CLI. */
export function formatNodeEventsSummary(s: NodeEventsSummary): string {
  const lines = [
    `node-events for period ${s.period}`,
    `  archive: ${s.archive.status}: ${s.archive.detail}`,
    `  mirror: ${s.mirror.status}: ${s.mirror.detail}`,
    `  stored: ${s.stored.inserted.length} new, ${s.stored.existing.length} already stored`,
  ];
  for (const e of [...s.archive.events, ...s.mirror.events]) {
    lines.push(
      `    node ${e.nodeId} ${e.kind}${e.fields.length ? ` (${e.fields.join(", ")})` : ""} [${e.eventKey}]`,
    );
  }
  for (const u of s.mirror.unattributed) {
    lines.push(`    ${u.type} ${u.transactionId}: ${u.note}`);
  }
  if (s.stored.suggested.length > 0) {
    lines.push(`  leaving suggestions opened (an operator must confirm or reject):`);
    for (const g of s.stored.suggested) lines.push(`    node ${g.nodeId}: ${g.reason}`);
  }
  return lines.join("\n");
}
