import type {
  Account,
  AllocatorParams,
  HolderAlert,
  HolderAlertKind,
  HolderAlertSeverity,
  HolderAlertState,
  NodeEvent,
  Snapshot,
  StakingConfig,
} from "@restaker/core";
import { holderAlerts, nodeEventsFromArchive, periodOf } from "@restaker/core";
import type { Db, HolderAlertClient, NewHolderAlert } from "@restaker/db";
import { getHolderAlertState, holderAlertClients, storeHolderAlertRun } from "@restaker/db";
import type { Mirror } from "@restaker/hedera";
import { fetchAccount } from "@restaker/hedera";
import type { FileArchive } from "../archive/file-archive.ts";
import { archivedNodePages } from "./node-events.ts";
import { loadArchivedSnapshot } from "./report.ts";

/**
 * Daily holder alerts (free tier "the check, the move button and alerts", build plan Section 3.2; risk
 * T7 "Same-day alerts"). Runs once a day after the snapshot of period P is archived.
 *
 * For every client not offboarded it calls core holderAlerts with
 * - previous view: the archived snapshot of P − 1 and the holder's account as read now (the mirror has
 *   no per-period account history; the stored state is the baseline across periods anyway),
 * - current view: the archived snapshot of P and the same account,
 * - the stored HolderAlertState as the baseline (none on a holder's first run),
 * - node events from the archive diff of consecutive periods since the stored state (at most
 *   NODE_EVENT_LOOKBACK periods back),
 * and stores the new alerts (idempotent per account, kind and period) with the new state, in one
 * transaction. Nothing is delivered. A re-run of the same period stores nothing new: core's state keeps
 * a condition from alerting twice and the store keeps one alert per account, kind and period.
 * One failing client never stops the run.
 */

/** How many periods back node events are diffed for a holder whose stored state is old. */
export const NODE_EVENT_LOOKBACK = 14;

export interface HolderAlertsStore {
  /** Clients to check: all but offboarded. */
  clients(): Promise<HolderAlertClient[]>;
  getState(accountId: string): Promise<HolderAlertState | undefined>;
  /** Stores one holder's alerts and state together; returns the alerts newly stored (not seen before). */
  storeRun(run: {
    accountId: string;
    state: HolderAlertState;
    alerts: readonly HolderAlert[];
  }): Promise<{ stored: { kind: string }[]; stateSaved: boolean }>;
}

export interface HolderAlertsDeps {
  store: HolderAlertsStore;
  archive: FileArchive;
  /** The holder's mirror account now (/api/v1/accounts/{id}). */
  fetchAccount(accountId: string): Promise<Account>;
  config?: StakingConfig;
  params?: AllocatorParams;
}

export function dbHolderAlertsStore(db: Db): HolderAlertsStore {
  return {
    clients: () => holderAlertClients(db),
    getState: async (accountId) => (await getHolderAlertState<HolderAlertState>(db, accountId))?.state,
    storeRun: async ({ accountId, state, alerts }) => {
      const rows: NewHolderAlert[] = alerts.map((a) => ({
        accountId: a.accountId,
        kind: a.kind,
        severity: a.severity,
        pd: a.period,
        payload: a,
      }));
      const r = await storeHolderAlertRun(db, { accountId, pd: state.period, state, alerts: rows });
      return { stored: r.inserted, stateSaved: r.stateSaved };
    },
  };
}

/** The production dependencies: the database store, mirror account reads and the file archive. */
export function dbHolderAlertDeps(db: Db, mirror: Mirror, archive: FileArchive): HolderAlertsDeps {
  return {
    store: dbHolderAlertsStore(db),
    archive,
    fetchAccount: async (accountId) => (await fetchAccount(mirror, accountId)).account,
  };
}

export interface HolderAlertsSummary {
  period: number;
  at: string;
  /** "skipped": P or P − 1 is not archived; nothing was checked. */
  status: "ok" | "skipped";
  detail: string;
  /** Clients considered (not offboarded). */
  clients: number;
  /** Clients compared and stored. */
  checked: number;
  /** Alerts core raised this run, and those newly stored (a re-run raises and stores none). */
  raised: number;
  stored: number;
  /** Newly stored alerts by kind and by severity. */
  byKind: Partial<Record<HolderAlertKind, number>>;
  bySeverity: Partial<Record<HolderAlertSeverity, number>>;
  skipped: { accountId: string; reason: string }[];
  errors: { accountId: string; error: string }[];
}

const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));

function snapshotAt(archive: FileArchive, period: number): Snapshot {
  const s = loadArchivedSnapshot(archive, period);
  if (s.period !== period)
    throw new Error(`the archive of period ${period} holds the snapshot of ${s.period}`);
  return s;
}

/** Node events of the archived consecutive periods in (from, to]. */
function archiveEvents(archive: FileArchive, from: number, to: number): NodeEvent[] {
  const snapshots: { period: number; nodePages: string[] }[] = [];
  for (let p = from; p <= to; p++)
    if (archive.has(p)) snapshots.push({ period: p, nodePages: archivedNodePages(archive, p) });
  return nodeEventsFromArchive(snapshots);
}

/** One pass over the clients for period P (default: the newest archived period). */
export async function runHolderAlerts(
  deps: HolderAlertsDeps,
  opts: { period?: number; now?: Date } = {},
): Promise<HolderAlertsSummary> {
  const now = opts.now ?? new Date();
  const period = opts.period ?? deps.archive.periods().at(-1) ?? periodOf(now.getTime() / 1000);
  const summary: HolderAlertsSummary = {
    period,
    at: now.toISOString(),
    status: "ok",
    detail: "",
    clients: 0,
    checked: 0,
    raised: 0,
    stored: 0,
    byKind: {},
    bySeverity: {},
    skipped: [],
    errors: [],
  };
  for (const p of [period, period - 1]) {
    if (!deps.archive.has(p)) return { ...summary, status: "skipped", detail: `period ${p} is not archived` };
  }
  const previous = snapshotAt(deps.archive, period - 1);
  const current = snapshotAt(deps.archive, period);
  // Events from the earliest period any holder needs, diffed once for the run.
  const earliest = period - NODE_EVENT_LOOKBACK;
  const events = archiveEvents(deps.archive, earliest, period);

  const clients = await deps.store.clients();
  summary.clients = clients.length;
  for (const { accountId } of clients) {
    try {
      const state = await deps.store.getState(accountId);
      if (state && state.period > period) {
        summary.skipped.push({
          accountId,
          reason: `alert state is for period ${state.period}, after ${period}`,
        });
        continue;
      }
      const account = await deps.fetchAccount(accountId);
      const r = holderAlerts(
        { snapshot: previous, account },
        { snapshot: current, account },
        { state, nodeEvents: events, params: deps.params, config: deps.config },
      );
      const { stored } = await deps.store.storeRun({ accountId, state: r.state, alerts: r.alerts });
      summary.checked++;
      summary.raised += r.alerts.length;
      const kinds = new Set(stored.map((s) => s.kind));
      for (const a of r.alerts) {
        if (!kinds.has(a.kind)) continue;
        summary.stored++;
        summary.byKind[a.kind] = (summary.byKind[a.kind] ?? 0) + 1;
        summary.bySeverity[a.severity] = (summary.bySeverity[a.severity] ?? 0) + 1;
      }
    } catch (e) {
      summary.errors.push({ accountId, error: errorText(e) });
    }
  }
  summary.detail =
    `period ${period - 1}→${period}: ${summary.checked}/${summary.clients} clients checked, ` +
    `${summary.stored} new alert(s), ${summary.skipped.length} skipped, ${summary.errors.length} error(s)`;
  return summary;
}

/** One-line-per-item text summary for the CLI. */
export function formatHolderAlertsSummary(s: HolderAlertsSummary): string {
  const lines = [`holder alerts ${s.status}: ${s.detail}`];
  for (const [kind, n] of Object.entries(s.byKind)) lines.push(`  ${kind}: ${n}`);
  for (const k of s.skipped) lines.push(`  skipped ${k.accountId}: ${k.reason}`);
  for (const e of s.errors) lines.push(`  error ${e.accountId}: ${e.error}`);
  return lines.join("\n");
}
