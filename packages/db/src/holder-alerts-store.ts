import { and, asc, desc, eq, gte, isNull, ne, sql } from "drizzle-orm";
import type { clientStatus, clientTier } from "./schema.ts";
import { clients, holderAlertRecords, holderAlertState } from "./schema.ts";
import type { Db } from "./store.ts";

/**
 * Stored holder alerts (packages/core holder-alerts.ts): the per-holder HolderAlertState each daily run
 * returns, and the alerts it emitted. Storage only, no delivery. This package does not depend on core,
 * so states and alert payloads are opaque JSON here: the caller passes core's HolderAlert and
 * HolderAlertState and casts what it reads back.
 *
 * Payloads may hold bigints (tinybar facts): they are stored as {"$bigint":"<decimal>"} and read back
 * as bigint, so an alert round-trips exactly. Keys whose value is undefined are dropped.
 */

type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];
type Conn = Db | Tx;

const BIGINT = "$bigint";

/** JSON-safe copy of `value` with bigints tagged (see the file comment). */
export function encodeJsonb(value: unknown): unknown {
  if (typeof value === "bigint") return { [BIGINT]: value.toString() };
  if (Array.isArray(value)) return value.map((v) => (v === undefined ? null : encodeJsonb(v)));
  if (value !== null && typeof value === "object") {
    if (value instanceof Date) return value.toISOString();
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) if (v !== undefined) out[k] = encodeJsonb(v);
    return out;
  }
  if (typeof value === "number" && !Number.isFinite(value)) throw new RangeError(`not JSON: ${value}`);
  if (typeof value === "function" || typeof value === "symbol")
    throw new TypeError(`not JSON: ${typeof value}`);
  return value;
}

/** Inverse of {@link encodeJsonb}. */
export function decodeJsonb(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(decodeJsonb);
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value);
    const [only] = entries;
    if (entries.length === 1 && only?.[0] === BIGINT && typeof only[1] === "string") return BigInt(only[1]);
    return Object.fromEntries(entries.map(([k, v]) => [k, decodeJsonb(v)]));
  }
  return value;
}

// ── Clients ───────────────────────────────────────────────────────────────

export interface HolderAlertClient {
  accountId: string;
  tier: (typeof clientTier.enumValues)[number];
  status: (typeof clientStatus.enumValues)[number];
}

/** Clients the daily holder-alerts run covers: every tier and status but offboarded, by account. */
export async function holderAlertClients(db: Conn): Promise<HolderAlertClient[]> {
  return db
    .select({ accountId: clients.accountId, tier: clients.tier, status: clients.status })
    .from(clients)
    .where(ne(clients.status, "offboarded"))
    .orderBy(asc(clients.accountId));
}

// ── State ─────────────────────────────────────────────────────────────────

export interface StoredHolderAlertState<S = unknown> {
  accountId: string;
  /** The state's period. */
  pd: number;
  state: S;
  updatedAt: Date;
}

/** The stored state of one holder, or undefined before their first run. */
export async function getHolderAlertState<S = unknown>(
  db: Conn,
  accountId: string,
): Promise<StoredHolderAlertState<S> | undefined> {
  const [row] = await db.select().from(holderAlertState).where(eq(holderAlertState.accountId, accountId));
  return row && { ...row, state: decodeJsonb(row.state) as S };
}

export interface HolderAlertStateInput {
  accountId: string;
  /** The state's period (HolderAlertState.period). */
  pd: number;
  /** A core HolderAlertState (JSON-safe). */
  state: unknown;
}

/**
 * Upserts a holder's state. The stored state only moves forward: a state for an earlier period than the
 * stored one is not saved (false). The same period overwrites (a re-run).
 */
export async function saveHolderAlertState(db: Conn, s: HolderAlertStateInput): Promise<boolean> {
  const state = encodeJsonb(s.state);
  const saved = await db
    .insert(holderAlertState)
    .values({ accountId: s.accountId, pd: s.pd, state, updatedAt: sql`now()` })
    .onConflictDoUpdate({
      target: holderAlertState.accountId,
      set: { pd: s.pd, state, updatedAt: sql`now()` },
      setWhere: sql`${holderAlertState.pd} <= ${s.pd}`,
    })
    .returning({ accountId: holderAlertState.accountId });
  return saved.length > 0;
}

// ── Alerts ────────────────────────────────────────────────────────────────

export interface NewHolderAlert {
  accountId: string;
  /** HolderAlert.kind. */
  kind: string;
  /** HolderAlert.severity. */
  severity: string;
  /** HolderAlert.period. */
  pd: number;
  /** The whole HolderAlert (bigints allowed). */
  payload: unknown;
}

export interface HolderAlertKey {
  id: bigint;
  accountId: string;
  kind: string;
  pd: number;
}

/**
 * Inserts alerts, idempotent per (account, kind, pd): an alert already stored is skipped. Returns the
 * rows actually inserted, in input order.
 */
export async function recordHolderAlerts(
  db: Conn,
  alerts: readonly NewHolderAlert[],
): Promise<HolderAlertKey[]> {
  if (alerts.length === 0) return [];
  const inserted = await db
    .insert(holderAlertRecords)
    .values(
      alerts.map((a) => ({
        accountId: a.accountId,
        kind: a.kind,
        severity: a.severity,
        pd: a.pd,
        payload: encodeJsonb(a.payload),
      })),
    )
    .onConflictDoNothing({
      target: [holderAlertRecords.accountId, holderAlertRecords.kind, holderAlertRecords.pd],
    })
    .returning({
      id: holderAlertRecords.id,
      accountId: holderAlertRecords.accountId,
      kind: holderAlertRecords.kind,
      pd: holderAlertRecords.pd,
    });
  return inserted.sort((x, y) => (x.id < y.id ? -1 : x.id > y.id ? 1 : 0));
}

export interface HolderAlertRunResult {
  inserted: HolderAlertKey[];
  /** False when a later period's state was already stored (nothing changed it). */
  stateSaved: boolean;
}

/** One holder's run result in one transaction: the new alerts and the new state together. */
export async function storeHolderAlertRun(
  db: Db,
  run: HolderAlertStateInput & { alerts: readonly NewHolderAlert[] },
): Promise<HolderAlertRunResult> {
  for (const a of run.alerts)
    if (a.accountId !== run.accountId) throw new RangeError(`alert for ${a.accountId}, not ${run.accountId}`);
  return db.transaction(async (tx) => {
    const inserted = await recordHolderAlerts(tx, run.alerts);
    const stateSaved = await saveHolderAlertState(tx, run);
    return { inserted, stateSaved };
  });
}

export interface StoredHolderAlert<P = unknown> {
  id: bigint;
  accountId: string;
  kind: string;
  severity: string;
  pd: number;
  /** The alert as recorded (bigints restored). */
  payload: P;
  createdAt: Date;
  acknowledgedAt: Date | null;
}

export interface HolderAlertsQuery {
  /** Only alerts of this period or later. */
  sincePd?: number;
  /** Default 100. */
  limit?: number;
  /** Only alerts not yet acknowledged. */
  unacknowledged?: boolean;
}

/**
 * One holder's stored alerts, newest period first; within a period in the order recorded (core's
 * most-severe-first order).
 */
export async function holderAlertsFor<P = unknown>(
  db: Conn,
  accountId: string,
  q: HolderAlertsQuery = {},
): Promise<StoredHolderAlert<P>[]> {
  const rows = await db
    .select()
    .from(holderAlertRecords)
    .where(
      and(
        eq(holderAlertRecords.accountId, accountId),
        q.sincePd === undefined ? undefined : gte(holderAlertRecords.pd, q.sincePd),
        q.unacknowledged ? isNull(holderAlertRecords.acknowledgedAt) : undefined,
      ),
    )
    .orderBy(desc(holderAlertRecords.pd), asc(holderAlertRecords.id))
    .limit(q.limit ?? 100);
  return rows.map((r) => ({ ...r, payload: decodeJsonb(r.payload) as P }));
}

export type AcknowledgeResult = "acknowledged" | "already" | "not-found";

/** Marks one of the holder's alerts acknowledged at `at` (first acknowledgement wins). */
export async function acknowledgeHolderAlert(
  db: Db,
  accountId: string,
  id: bigint,
  at: Date,
): Promise<AcknowledgeResult> {
  const mine = and(eq(holderAlertRecords.id, id), eq(holderAlertRecords.accountId, accountId));
  const updated = await db
    .update(holderAlertRecords)
    .set({ acknowledgedAt: at })
    .where(and(mine, isNull(holderAlertRecords.acknowledgedAt)))
    .returning({ id: holderAlertRecords.id });
  if (updated.length > 0) return "acknowledged";
  const [exists] = await db.select({ id: holderAlertRecords.id }).from(holderAlertRecords).where(mine);
  return exists ? "already" : "not-found";
}
