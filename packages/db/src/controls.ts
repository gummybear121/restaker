import { and, desc, eq, inArray, isNotNull, lte, max, or, sql } from "drizzle-orm";
import { auditLog, clients, consents, executions, nodes, operatorControls, proposals } from "./schema.ts";
import type { Db } from "./store.ts";

// ---------------------------------------------------------------------------------------------------
// Operator kill switches (build plan Phase 2 task J)
// ---------------------------------------------------------------------------------------------------

export const CONTROL_KEYS = ["proposals", "fee_pulls"] as const;
export type ControlKey = (typeof CONTROL_KEYS)[number];

export function isControlKey(key: string): key is ControlKey {
  return (CONTROL_KEYS as readonly string[]).includes(key);
}

export interface Control {
  key: ControlKey;
  enabled: boolean;
  /** Null only for a switch that was never set (the default: enabled). */
  reason: string | null;
  changedAt: Date | null;
  changedBy: string | null;
}

export class KillSwitchError extends Error {
  override name = "KillSwitchError";
  readonly key: ControlKey;
  readonly reason: string | null;
  constructor(control: Control) {
    super(
      `${control.key} are switched off` +
        (control.reason ? `: ${control.reason}` : "") +
        (control.changedBy ? ` (by ${control.changedBy} at ${control.changedAt?.toISOString()})` : ""),
    );
    this.key = control.key;
    this.reason = control.reason;
  }
}

const defaultControl = (key: ControlKey): Control => ({
  key,
  enabled: true,
  reason: null,
  changedAt: null,
  changedBy: null,
});

/** The switch's state. No row means it was never set: enabled. */
export async function getControl(db: Db, key: ControlKey): Promise<Control> {
  const [row] = await db.select().from(operatorControls).where(eq(operatorControls.key, key));
  return row ? { ...row, key } : defaultControl(key);
}

/** Every switch, in CONTROL_KEYS order. */
export async function listControls(db: Db): Promise<Control[]> {
  const rows = await db.select().from(operatorControls);
  const byKey = new Map(rows.map((r) => [r.key, r]));
  return CONTROL_KEYS.map((key) => {
    const r = byKey.get(key);
    return r ? { ...r, key } : defaultControl(key);
  });
}

export interface SetControlInput {
  enabled: boolean;
  /** Why: required, it is the audit trail. */
  reason: string;
  /** Who: operator name or role. */
  actor: string;
  now?: Date;
}

const controlJson = (c: Control) => ({
  enabled: c.enabled,
  reason: c.reason,
  changedAt: c.changedAt?.toISOString() ?? null,
  changedBy: c.changedBy,
});

/** Turns a switch on or off and records the change in audit_log, in one transaction. */
export async function setControl(db: Db, key: ControlKey, input: SetControlInput): Promise<Control> {
  if (!isControlKey(key)) throw new Error(`unknown control: ${String(key)}`);
  const reason = input.reason.trim();
  const actor = input.actor.trim();
  if (!reason) throw new Error("a reason is required to change a control");
  if (!actor) throw new Error("an actor is required to change a control");
  const changedAt = input.now ?? new Date();
  return db.transaction(async (tx) => {
    // Lock the row (if any) so two operators cannot interleave before/after in the audit log.
    const [prev] = await tx
      .select()
      .from(operatorControls)
      .where(eq(operatorControls.key, key))
      .for("update");
    const before: Control = prev ? { ...prev, key } : defaultControl(key);
    const values = { key, enabled: input.enabled, reason, changedAt, changedBy: actor };
    await tx
      .insert(operatorControls)
      .values(values)
      .onConflictDoUpdate({
        target: operatorControls.key,
        set: { enabled: values.enabled, reason, changedAt, changedBy: actor },
      });
    const after: Control = { ...values };
    await tx.insert(auditLog).values({
      at: changedAt,
      actor,
      entity: "operator_control",
      entityId: key,
      action: input.enabled ? "enable" : "disable",
      before: controlJson(before),
      after: controlJson(after),
    });
    return after;
  });
}

/** Throws KillSwitchError when the switch is off. */
export async function assertEnabled(db: Db, key: ControlKey): Promise<void> {
  const c = await getControl(db, key);
  if (!c.enabled) throw new KillSwitchError(c);
}

// ---------------------------------------------------------------------------------------------------
// Proposal queries for the daily `allocate` job (apps/agent/src/jobs/propose.ts)
// ---------------------------------------------------------------------------------------------------

/** A client with a consent on file, and what the allocator needs from the database about them. */
export interface ProposalCandidateRow {
  accountId: string;
  tier: "free" | "paid";
  status: "onboarding" | "active";
  /** Terms version of the client's latest consent. */
  termsVersion: string;
  residencyDeclared: string;
  ipCountry: string | null;
  consentAt: Date;
  /** Period of the client's last confirmed move, if any. */
  lastMovePeriod: number | null;
}

/**
 * Clients that are onboarding or active, each with their latest consent (by time). The caller checks
 * the terms version and the geo gates: a client whose latest consent is under older terms has no
 * current consent and gets no proposal.
 */
export async function proposalCandidates(db: Db): Promise<ProposalCandidateRow[]> {
  const latest = await db
    .selectDistinctOn([consents.accountId], {
      accountId: clients.accountId,
      tier: clients.tier,
      status: clients.status,
      termsVersion: consents.termsVersion,
      residencyDeclared: consents.residencyDeclared,
      ipCountry: consents.ipCountry,
      consentAt: consents.ts,
    })
    .from(consents)
    .innerJoin(clients, eq(clients.accountId, consents.accountId))
    .where(inArray(clients.status, ["onboarding", "active"]))
    .orderBy(consents.accountId, desc(consents.ts), desc(consents.id));
  if (latest.length === 0) return [];
  const moves = await db
    .select({ accountId: proposals.accountId, pd: max(executions.confirmedPd) })
    .from(executions)
    .innerJoin(proposals, eq(proposals.id, executions.proposalId))
    .where(
      and(
        isNotNull(executions.confirmedPd),
        inArray(
          proposals.accountId,
          latest.map((c) => c.accountId),
        ),
      ),
    )
    .groupBy(proposals.accountId);
  const lastMove = new Map(moves.map((m) => [m.accountId, m.pd]));
  return latest.map((c) => ({
    ...c,
    status: c.status as "onboarding" | "active",
    lastMovePeriod: lastMove.get(c.accountId) ?? null,
  }));
}

export type ProposalRow = typeof proposals.$inferSelect;
export type NewProposalRow = typeof proposals.$inferInsert;

/** Every open proposal (any period) and every proposal of period `pd` (any state). */
export async function proposalsOpenOrFor(db: Db, pd: number): Promise<ProposalRow[]> {
  return db
    .select()
    .from(proposals)
    .where(or(eq(proposals.state, "open"), eq(proposals.pd, pd)))
    .orderBy(proposals.pd, proposals.accountId);
}

/** Nodes carrying a human-confirmed "leaving" flag (operator console): never targets. */
export async function leavingNodes(db: Db): Promise<number[]> {
  const rows = await db
    .select({ nodeId: nodes.nodeId })
    .from(nodes)
    .where(sql`'leaving' = ANY(${nodes.flags})`)
    .orderBy(nodes.nodeId);
  return rows.map((r) => r.nodeId);
}

export interface WriteProposalsResult {
  /** IDs written now. */
  inserted: string[];
  /** IDs not written: the (client, period) already has a proposal, or the client still has an open one. */
  existing: string[];
  /** Open proposals of earlier periods past their expiry, marked expired to make room. */
  expired: string[];
}

const proposalJson = (p: typeof proposals.$inferInsert) =>
  Object.fromEntries(
    Object.entries(p).map(([k, v]) => [
      k,
      typeof v === "bigint" ? v.toString() : v instanceof Date ? v.toISOString() : v,
    ]),
  );

/**
 * Writes proposals idempotently, in one transaction. Per row: an open proposal of the same client whose
 * expiry has passed is first marked expired; then the row is inserted unless the (client, period) already
 * has one or the client still has a live open proposal (proposals_one_open_per_account_uq). Every
 * insert and expiry is recorded in audit_log.
 */
export async function writeProposals(
  db: Db,
  rows: readonly NewProposalRow[],
  opts: { now: Date; actor: string },
): Promise<WriteProposalsResult> {
  const result: WriteProposalsResult = { inserted: [], existing: [], expired: [] };
  if (rows.length === 0) return result;
  await db.transaction(async (tx) => {
    for (const row of rows) {
      const stale = await tx
        .update(proposals)
        .set({ state: "expired" })
        .where(
          and(
            eq(proposals.accountId, row.accountId),
            eq(proposals.state, "open"),
            lte(proposals.expiresAt, opts.now),
          ),
        )
        .returning({ id: proposals.id });
      for (const s of stale) {
        result.expired.push(s.id);
        await tx.insert(auditLog).values({
          at: opts.now,
          actor: opts.actor,
          entity: "proposal",
          entityId: s.id,
          action: "expire",
          before: { state: "open" },
          after: { state: "expired" },
        });
      }
      const inserted = await tx
        .insert(proposals)
        .values({ ...row, state: "open" })
        .onConflictDoNothing()
        .returning({ id: proposals.id });
      if (inserted.length === 0) {
        result.existing.push(row.id);
        continue;
      }
      result.inserted.push(row.id);
      await tx.insert(auditLog).values({
        at: opts.now,
        actor: opts.actor,
        entity: "proposal",
        entityId: row.id,
        action: "create",
        after: proposalJson({ ...row, state: "open" }),
      });
    }
  });
  return result;
}
