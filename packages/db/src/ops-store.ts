import { and, count, desc, eq, inArray, isNull, max, min } from "drizzle-orm";
import type { Control } from "./controls.ts";
import { leavingNodes, listControls } from "./controls.ts";
import { auditLog, ledgerOutbox, nodeEvents, nodeFlagSuggestions, nodes, proposals } from "./schema.ts";
import type { Db } from "./store.ts";

/**
 * Operator console store (build plan Phase 2 tasks I and J): node events, "leaving" flags that a human
 * confirms or rejects, and the overview the console shows.
 *
 * A suggestion lives in node_flag_suggestions and is never read as a flag. Only confirmLeaving puts
 * 'leaving' into nodes.flags, which is what the allocator excludes (controls.ts leavingNodes). Every
 * suggestion and every review is written to audit_log in the same transaction, as entity "node".
 */

/** An operator mistake (unknown node, nothing to reject, not flagged): the CLI prints it, exit code 1. */
export class OpsError extends Error {
  override name = "OpsError";
}

export const LEAVING = "leaving";

// ---------------------------------------------------------------------------------------------------
// Node events (Phase 2 task I)
// ---------------------------------------------------------------------------------------------------

export type NodeEventKindValue = (typeof nodeEvents.$inferInsert)["kind"];
export type NodeEventSource = "archive" | "mirror" | "operator";

export interface NodeEventInput {
  /** Idempotency key: `archive:<pd>:<node>:<signal>` or `mirror:<consensus_timestamp>`. */
  eventKey: string;
  nodeId: number;
  kind: NodeEventKindValue;
  /** Snapshot diff: the period the change is first visible in. Mirror: the transaction's period. */
  pd: number | null;
  source: NodeEventSource;
  fields: readonly string[];
  /** JSON-safe detail (no bigint). */
  detail?: Record<string, unknown> | null | undefined;
  sourceUrl?: string | null | undefined;
  /** Set when the event hints that the node may be leaving: the reason an operator reviews. */
  suggestLeaving?: string | null | undefined;
}

export interface RecordedSuggestion {
  id: bigint;
  nodeId: number;
  eventKey: string;
  reason: string;
}

export interface RecordNodeEventsResult {
  /** Event keys written now. */
  inserted: string[];
  /** Event keys already stored (a re-run). */
  existing: string[];
  /** Leaving suggestions opened now. */
  suggested: RecordedSuggestion[];
  /** Event keys whose suggestion was not opened because the node is already flagged leaving. */
  alreadyLeaving: string[];
}

/**
 * Stores node events idempotently on their event key, and opens one leaving suggestion per suggesting
 * event (never a flag), all in one transaction. A re-run writes nothing; a suggestion an operator has
 * already rejected is not reopened by the same event.
 */
export async function recordNodeEvents(
  db: Db,
  events: readonly NodeEventInput[],
  opts: { actor: string; now: Date },
): Promise<RecordNodeEventsResult> {
  const result: RecordNodeEventsResult = { inserted: [], existing: [], suggested: [], alreadyLeaving: [] };
  if (events.length === 0) return result;
  await db.transaction(async (tx) => {
    for (const e of events) {
      if (!Number.isSafeInteger(e.nodeId) || e.nodeId < 0) throw new Error(`bad node id ${e.nodeId}`);
      const [ins] = await tx
        .insert(nodeEvents)
        .values({
          nodeId: e.nodeId,
          kind: e.kind,
          pd: e.pd,
          source: e.source,
          fields: [...e.fields],
          detail: e.detail ?? null,
          sourceUrl: e.sourceUrl ?? null,
          eventKey: e.eventKey,
          observedAt: opts.now,
        })
        .onConflictDoNothing({ target: nodeEvents.eventKey })
        .returning({ id: nodeEvents.id });
      let eventId = ins?.id;
      if (eventId === undefined) {
        result.existing.push(e.eventKey);
        const [row] = await tx
          .select({ id: nodeEvents.id })
          .from(nodeEvents)
          .where(eq(nodeEvents.eventKey, e.eventKey));
        eventId = row?.id;
      } else {
        result.inserted.push(e.eventKey);
      }
      if (!e.suggestLeaving || eventId === undefined) continue;
      const [node] = await tx.select({ flags: nodes.flags }).from(nodes).where(eq(nodes.nodeId, e.nodeId));
      if (node?.flags.includes(LEAVING)) {
        result.alreadyLeaving.push(e.eventKey);
        continue;
      }
      const [s] = await tx
        .insert(nodeFlagSuggestions)
        .values({
          nodeId: e.nodeId,
          flag: LEAVING,
          eventId,
          reason: e.suggestLeaving,
          source: opts.actor,
          suggestedAt: opts.now,
        })
        .onConflictDoNothing({ target: nodeFlagSuggestions.eventId })
        .returning({ id: nodeFlagSuggestions.id });
      if (!s) continue;
      result.suggested.push({ id: s.id, nodeId: e.nodeId, eventKey: e.eventKey, reason: e.suggestLeaving });
      await tx.insert(auditLog).values({
        at: opts.now,
        actor: opts.actor,
        entity: "node",
        entityId: String(e.nodeId),
        action: "suggest_leaving",
        after: { suggestion: s.id.toString(), eventKey: e.eventKey, reason: e.suggestLeaving },
      });
    }
  });
  return result;
}

// ---------------------------------------------------------------------------------------------------
// Leaving flags: list, confirm, reject, clear (Phase 2 task J1)
// ---------------------------------------------------------------------------------------------------

export type SuggestionState = "open" | "confirmed" | "rejected";

export interface LeavingSuggestion {
  id: bigint;
  nodeId: number;
  reason: string;
  /** Who suggested: the job's actor name. */
  source: string;
  suggestedAt: Date;
  state: SuggestionState;
  reviewedBy: string | null;
  reviewedAt: Date | null;
  reviewReason: string | null;
  /** The event behind the suggestion, if any. */
  event: { id: bigint; kind: NodeEventKindValue; pd: number | null; source: string; fields: string[] } | null;
}

export interface ListSuggestionsOptions {
  /** Default "open". */
  state?: SuggestionState | "all";
  nodeId?: number;
  limit?: number;
}

/** Leaving suggestions, newest first. Open ones are what the operator has to review. */
export async function listLeavingSuggestions(
  db: Db,
  opts: ListSuggestionsOptions = {},
): Promise<LeavingSuggestion[]> {
  const state = opts.state ?? "open";
  const where = and(
    eq(nodeFlagSuggestions.flag, LEAVING),
    state === "all" ? undefined : eq(nodeFlagSuggestions.state, state),
    opts.nodeId === undefined ? undefined : eq(nodeFlagSuggestions.nodeId, opts.nodeId),
  );
  const rows = await db
    .select({ s: nodeFlagSuggestions, e: nodeEvents })
    .from(nodeFlagSuggestions)
    .leftJoin(nodeEvents, eq(nodeEvents.id, nodeFlagSuggestions.eventId))
    .where(where)
    .orderBy(desc(nodeFlagSuggestions.suggestedAt), desc(nodeFlagSuggestions.id))
    .limit(opts.limit ?? 200);
  return rows.map(({ s, e }) => ({
    id: s.id,
    nodeId: s.nodeId,
    reason: s.reason,
    source: s.source,
    suggestedAt: s.suggestedAt,
    state: s.state as SuggestionState,
    reviewedBy: s.reviewedBy,
    reviewedAt: s.reviewedAt,
    reviewReason: s.reviewReason,
    event: e ? { id: e.id, kind: e.kind, pd: e.pd, source: e.source, fields: e.fields } : null,
  }));
}

export interface ReviewInput {
  /** Who: operator name or role. */
  actor: string;
  /** Why: required, it is the audit trail. */
  reason: string;
  now?: Date;
}

export interface LeavingReview {
  nodeId: number;
  /** nodes.flags after the change (null when the node is not in the nodes table). */
  flags: string[] | null;
  /** True when nodes.flags carried 'leaving' before the call. */
  wasLeaving: boolean;
  /** Open suggestions this call closed. */
  suggestions: bigint[];
  /** False for a confirm of a node already flagged with no open suggestion: nothing written. */
  changed: boolean;
}

function checkReview(nodeId: number, input: ReviewInput): { actor: string; reason: string; at: Date } {
  if (!Number.isSafeInteger(nodeId) || nodeId < 0) throw new OpsError(`bad node id: ${nodeId}`);
  const actor = input.actor.trim();
  const reason = input.reason.trim();
  if (!actor) throw new OpsError("an actor is required");
  if (!reason) throw new OpsError("a reason is required");
  return { actor, reason, at: input.now ?? new Date() };
}

type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

/** Closes the node's open leaving suggestions with `state`; returns their ids and event ids. */
async function closeOpenSuggestions(
  tx: Tx,
  nodeId: number,
  state: "confirmed" | "rejected",
  r: { actor: string; reason: string; at: Date },
): Promise<{ ids: bigint[]; eventIds: bigint[] }> {
  const rows = await tx
    .update(nodeFlagSuggestions)
    .set({ state, reviewedBy: r.actor, reviewedAt: r.at, reviewReason: r.reason })
    .where(
      and(
        eq(nodeFlagSuggestions.nodeId, nodeId),
        eq(nodeFlagSuggestions.flag, LEAVING),
        eq(nodeFlagSuggestions.state, "open"),
      ),
    )
    .returning({ id: nodeFlagSuggestions.id, eventId: nodeFlagSuggestions.eventId });
  return {
    ids: rows.map((x) => x.id).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)),
    eventIds: rows.flatMap((x) => (x.eventId === null ? [] : [x.eventId])),
  };
}

const ids = (xs: readonly bigint[]) => xs.map(String);

/**
 * Confirms that a node is leaving: adds 'leaving' to nodes.flags (the allocator then never targets it),
 * closes its open suggestions as confirmed and marks their events confirmed. Works without a suggestion
 * too (an operator acting on an announcement). The node must be in the nodes table.
 */
export async function confirmLeaving(db: Db, nodeId: number, input: ReviewInput): Promise<LeavingReview> {
  const r = checkReview(nodeId, input);
  return db.transaction(async (tx) => {
    const [node] = await tx
      .select({ flags: nodes.flags })
      .from(nodes)
      .where(eq(nodes.nodeId, nodeId))
      .for("update");
    if (!node) throw new OpsError(`node ${nodeId} is not in the nodes table (import a snapshot first)`);
    const wasLeaving = node.flags.includes(LEAVING);
    const flags = wasLeaving ? node.flags : [...node.flags, LEAVING];
    if (!wasLeaving) await tx.update(nodes).set({ flags }).where(eq(nodes.nodeId, nodeId));
    const closed = await closeOpenSuggestions(tx, nodeId, "confirmed", r);
    if (closed.eventIds.length > 0) {
      await tx
        .update(nodeEvents)
        .set({ confirmedBy: r.actor, confirmedAt: r.at })
        .where(and(inArray(nodeEvents.id, closed.eventIds), isNull(nodeEvents.confirmedBy)));
    }
    const changed = !wasLeaving || closed.ids.length > 0;
    if (changed) {
      await tx.insert(auditLog).values({
        at: r.at,
        actor: r.actor,
        entity: "node",
        entityId: String(nodeId),
        action: "confirm_leaving",
        before: { flags: node.flags, openSuggestions: ids(closed.ids) },
        after: { flags, reason: r.reason, confirmedSuggestions: ids(closed.ids) },
      });
    }
    return { nodeId, flags, wasLeaving, suggestions: closed.ids, changed };
  });
}

/**
 * Rejects the node's open leaving suggestions. The node's flags are untouched: a node already confirmed
 * leaving stays flagged until clearLeaving. Throws OpsError when there is no open suggestion.
 */
export async function rejectLeaving(db: Db, nodeId: number, input: ReviewInput): Promise<LeavingReview> {
  const r = checkReview(nodeId, input);
  return db.transaction(async (tx) => {
    const [node] = await tx
      .select({ flags: nodes.flags })
      .from(nodes)
      .where(eq(nodes.nodeId, nodeId))
      .for("update");
    const closed = await closeOpenSuggestions(tx, nodeId, "rejected", r);
    if (closed.ids.length === 0) throw new OpsError(`node ${nodeId} has no open leaving suggestion`);
    const flags = node?.flags ?? null;
    await tx.insert(auditLog).values({
      at: r.at,
      actor: r.actor,
      entity: "node",
      entityId: String(nodeId),
      action: "reject_leaving",
      before: { flags, openSuggestions: ids(closed.ids) },
      after: { flags, reason: r.reason, rejectedSuggestions: ids(closed.ids) },
    });
    return {
      nodeId,
      flags,
      wasLeaving: flags?.includes(LEAVING) ?? false,
      suggestions: closed.ids,
      changed: true,
    };
  });
}

/**
 * Removes a confirmed 'leaving' flag (the node stays after all, or it was confirmed by mistake). The
 * allocator may target the node again. Throws OpsError when the node is not flagged.
 */
export async function clearLeaving(db: Db, nodeId: number, input: ReviewInput): Promise<LeavingReview> {
  const r = checkReview(nodeId, input);
  return db.transaction(async (tx) => {
    const [node] = await tx
      .select({ flags: nodes.flags })
      .from(nodes)
      .where(eq(nodes.nodeId, nodeId))
      .for("update");
    if (!node?.flags.includes(LEAVING)) throw new OpsError(`node ${nodeId} is not flagged leaving`);
    const flags = node.flags.filter((f) => f !== LEAVING);
    await tx.update(nodes).set({ flags }).where(eq(nodes.nodeId, nodeId));
    await tx.insert(auditLog).values({
      at: r.at,
      actor: r.actor,
      entity: "node",
      entityId: String(nodeId),
      action: "clear_leaving",
      before: { flags: node.flags },
      after: { flags, reason: r.reason },
    });
    return { nodeId, flags, wasLeaving: true, suggestions: [], changed: true };
  });
}

// ---------------------------------------------------------------------------------------------------
// Overview (Phase 2 task J3)
// ---------------------------------------------------------------------------------------------------

export interface OutboxOverview {
  pending: number;
  submitted: number;
  confirmed: number;
  failed: number;
  /** queued_at of the oldest pending message. */
  oldestPendingAt: Date | null;
  oldestPendingAgeSeconds: number | null;
  /** Highest topic sequence number of a confirmed message. */
  lastConfirmedSeq: bigint | null;
}

export interface AuditEntry {
  id: bigint;
  at: Date;
  actor: string;
  entity: string;
  entityId: string;
  action: string;
  before: unknown;
  after: unknown;
}

export interface OpsOverview {
  at: Date;
  outbox: OutboxOverview;
  controls: Control[];
  leaving: {
    /** Nodes carrying the confirmed flag (what the allocator excludes). */
    confirmed: number[];
    /** Open suggestions awaiting an operator. */
    open: LeavingSuggestion[];
  };
  openProposals: number;
  recentAudit: AuditEntry[];
}

export async function outboxOverview(db: Db, now: Date): Promise<OutboxOverview> {
  const [byState, [last]] = await Promise.all([
    db
      .select({ state: ledgerOutbox.state, n: count(), oldest: min(ledgerOutbox.queuedAt) })
      .from(ledgerOutbox)
      .groupBy(ledgerOutbox.state),
    db
      .select({ seq: max(ledgerOutbox.topicSeq) })
      .from(ledgerOutbox)
      .where(eq(ledgerOutbox.state, "confirmed")),
  ]);
  const n = (s: string) => byState.find((r) => r.state === s)?.n ?? 0;
  const oldest = byState.find((r) => r.state === "pending")?.oldest ?? null;
  return {
    pending: n("pending"),
    submitted: n("submitted"),
    confirmed: n("confirmed"),
    failed: n("failed"),
    oldestPendingAt: oldest,
    oldestPendingAgeSeconds: oldest
      ? Math.max(0, Math.floor((now.getTime() - oldest.getTime()) / 1000))
      : null,
    lastConfirmedSeq: last?.seq ?? null,
  };
}

/** The operator console's state: outbox, kill switches, leaving flags, open proposals, recent audit. */
export async function opsOverview(
  db: Db,
  opts: { now?: Date; auditLimit?: number } = {},
): Promise<OpsOverview> {
  const now = opts.now ?? new Date();
  const [outbox, controls, confirmed, open, [proposalCount], audit] = await Promise.all([
    outboxOverview(db, now),
    listControls(db),
    leavingNodes(db),
    listLeavingSuggestions(db, { state: "open" }),
    db.select({ n: count() }).from(proposals).where(eq(proposals.state, "open")),
    db
      .select()
      .from(auditLog)
      .orderBy(desc(auditLog.id))
      .limit(opts.auditLimit ?? 10),
  ]);
  return {
    at: now,
    outbox,
    controls,
    leaving: { confirmed, open },
    openProposals: proposalCount?.n ?? 0,
    recentAudit: audit,
  };
}

/** nodes.flags of one node (null when the node is not in the nodes table). */
export async function nodeFlags(db: Db, nodeId: number): Promise<string[] | null> {
  const [row] = await db.select({ flags: nodes.flags }).from(nodes).where(eq(nodes.nodeId, nodeId));
  return row?.flags ?? null;
}
