import type { Db, OpsOverview } from "@restaker/db";
import { opsOverview } from "@restaker/db";
import type { HealthCheck, HealthDeps, HealthThresholds } from "./health.ts";
import { DEFAULT_HEALTH_THRESHOLDS, runHealth } from "./health.ts";

/**
 * Operator console view (build plan Phase 2 task J3: "a view of the outbox and alerts"). Combines the
 * database overview (outbox, kill switches, leaving flags, open proposals, recent audit) with the health
 * checks, as compact text for a terminal or as JSON.
 */
export interface OpsView {
  at: Date;
  overview: OpsOverview;
  /** Health checks; empty when the view was built without health deps. */
  checks: HealthCheck[];
}

export interface OpsViewDeps {
  db: Db;
  /** Mirror and archive for the health checks (the database is passed on). Omit to skip them. */
  health?: Omit<HealthDeps, "db">;
}

export interface OpsViewOptions {
  now?: Date;
  auditLimit?: number;
  thresholds?: HealthThresholds;
}

export async function buildOpsView(deps: OpsViewDeps, opts: OpsViewOptions = {}): Promise<OpsView> {
  const now = opts.now ?? new Date();
  const [overview, checks] = await Promise.all([
    opsOverview(deps.db, { now, ...(opts.auditLimit === undefined ? {} : { auditLimit: opts.auditLimit }) }),
    deps.health
      ? runHealth({ ...deps.health, db: deps.db }, now, opts.thresholds ?? DEFAULT_HEALTH_THRESHOLDS)
      : Promise.resolve([]),
  ]);
  return { at: now, overview, checks };
}

/** What needs an operator now: health alerts, failed ledger messages, switches off, open suggestions. */
export function attention(v: OpsView): string[] {
  const out = v.checks.filter((c) => c.status === "alert").map((c) => `${c.name}: ${c.detail}`);
  const o = v.overview;
  if (o.outbox.failed > 0) out.push(`ledger outbox: ${o.outbox.failed} failed message(s)`);
  for (const c of o.controls) {
    if (!c.enabled) out.push(`kill switch: ${c.key} are OFF (${c.reason ?? "no reason"})`);
  }
  if (o.leaving.open.length > 0) {
    const nodes = [...new Set(o.leaving.open.map((s) => s.nodeId))].sort((a, b) => a - b);
    out.push(
      `leaving: ${o.leaving.open.length} open suggestion(s) to review for node(s) ${nodes.join(", ")}`,
    );
  }
  return out;
}

const iso = (d: Date | null) => (d ? d.toISOString().replace(/\.000Z$/, "Z") : "-");

export function formatAge(seconds: number): string {
  const d = Math.floor(seconds / 86_400);
  const h = Math.floor((seconds % 86_400) / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  if (d > 0) return `${d}d ${h}h`;
  if (h > 0) return `${h}h ${m}m`;
  if (m > 0) return `${m}m`;
  return `${seconds}s`;
}

export function formatOpsView(v: OpsView): string {
  const o = v.overview;
  const lines: string[] = [`Restaker operator console, ${iso(v.at)}`, ""];

  const todo = attention(v);
  lines.push(todo.length === 0 ? "Attention: nothing" : `Attention (${todo.length})`);
  for (const t of todo) lines.push(`  ! ${t}`);

  if (v.checks.length > 0) {
    const by = (s: HealthCheck["status"]) => v.checks.filter((c) => c.status === s).map((c) => c.name);
    const skipped = by("skipped");
    lines.push(
      "",
      `Health: ${by("ok").length} ok, ${by("alert").length} alert, ${skipped.length} skipped` +
        (skipped.length > 0 ? ` (${skipped.join(", ")})` : ""),
    );
  } else {
    lines.push("", "Health: not run");
  }

  lines.push("", "Kill switches");
  for (const c of o.controls) {
    const state = c.enabled ? "on " : "OFF";
    const why = c.changedBy ? `  ${c.reason ?? ""} (${c.changedBy}, ${iso(c.changedAt)})` : "  never set";
    lines.push(`  ${c.key.padEnd(10)} ${state}${why}`);
  }

  const ob = o.outbox;
  const oldest =
    ob.oldestPendingAgeSeconds === null ? "" : `, oldest ${formatAge(ob.oldestPendingAgeSeconds)}`;
  lines.push(
    "",
    `Ledger outbox: ${ob.pending} pending${oldest}, ${ob.submitted} submitted, ${ob.failed} failed, ` +
      `${ob.confirmed} confirmed; last topic seq ${ob.lastConfirmedSeq ?? "-"}`,
    `Open proposals: ${o.openProposals}`,
  );

  lines.push(
    "",
    `Leaving: confirmed [${o.leaving.confirmed.join(", ")}]; ${o.leaving.open.length} open suggestion(s)`,
  );
  for (const s of o.leaving.open) {
    const ev = s.event
      ? ` [${s.event.source} ${s.event.kind}${s.event.pd === null ? "" : ` pd ${s.event.pd}`}]`
      : "";
    lines.push(`  #${s.id} node ${s.nodeId} ${iso(s.suggestedAt)}: ${s.reason}${ev}`);
  }
  if (o.leaving.open.length > 0) {
    lines.push(`  review: agent leaving confirm|reject <node> --reason "..." --actor <name>`);
  }

  lines.push("", `Recent audit (${o.recentAudit.length})`);
  for (const a of o.recentAudit) {
    lines.push(`  ${iso(a.at)} ${a.actor} ${a.entity}/${a.entityId} ${a.action}`);
  }
  return lines.join("\n");
}

/** JSON-safe copy: bigints as strings, dates as ISO strings. */
function plain(v: unknown): unknown {
  if (typeof v === "bigint") return v.toString();
  if (v instanceof Date) return v.toISOString();
  if (Array.isArray(v)) return v.map(plain);
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, plain(x)]));
  return v;
}

export function opsViewJson(v: OpsView): unknown {
  return plain({ ...v, attention: attention(v) });
}
