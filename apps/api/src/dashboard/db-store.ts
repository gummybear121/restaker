import type { Period } from "@restaker/core";
import { periodOf } from "@restaker/core";
import type { Db } from "@restaker/db";
import * as db from "@restaker/db";
import type {
  DashboardAllowance,
  DashboardClient,
  DashboardExecution,
  DashboardFeeAssessment,
  DashboardProposal,
  DashboardStore,
} from "./routes.ts";

/**
 * The dashboard's reads over packages/db's exported queries. packages/db has no per-account reads yet,
 * so most methods use a query written for an agent job and keep the account's rows: correct, but each
 * call reads every client's (or every open proposal's) rows. See the gaps listed in the report and in
 * DB_GAPS below; each gap is one indexed query to add to packages/db.
 */
export type DashboardDbQueries = Pick<
  typeof db,
  | "allowanceWatchClients"
  | "proposalCandidates"
  | "payoutKeeperClients"
  | "listOpenProposals"
  | "proposalsOpenOrFor"
  | "shadowProposals"
  | "getExecution"
  | "feeAssessmentForMonth"
  | "getFeeCollection"
  | "nextFees"
>;

/** Queries packages/db lacks, by the store method that works around them. */
export const DB_GAPS = {
  client: "no client-by-account read (tier, status, allowance_cap)",
  currentProposal: "no open-proposal-by-account read",
  recentExecutions: "no executions-by-account read (proposals joined with executions)",
  feeAssessments: "no assessments-by-account read with their collections",
  recentAlerts: "holder alerts and their HolderAlertState are not stored",
} as const;

/** First and last period of the UTC calendar month containing `pd`. */
export function calendarMonth(pd: Period): { from: Period; to: Period } {
  const d = new Date(pd * 86_400_000);
  const y = d.getUTCFullYear();
  const m = d.getUTCMonth();
  return {
    from: periodOf(Date.UTC(y, m, 1) / 1000),
    to: periodOf(Date.UTC(y, m + 1, 1) / 1000) - 1,
  };
}

/** The calendar months overlapping fromPd..toPd, newest first. */
export function monthsBetween(fromPd: Period, toPd: Period): { from: Period; to: Period }[] {
  const months: { from: Period; to: Period }[] = [];
  for (let pd = toPd; pd >= fromPd;) {
    const month = calendarMonth(pd);
    months.push(month);
    pd = month.from - 1;
  }
  return months;
}

const OPEN = new Set(["open", "signed"]);

export function createDbDashboardStore(conn: Db, q: DashboardDbQueries = db): DashboardStore {
  return {
    async client(accountId): Promise<DashboardClient | undefined> {
      // Three partial lists; together they cover every client but a free one that is paused without a
      // current consent, or offboarded. Only the first and second carry the status.
      const watched = (await q.allowanceWatchClients(conn)).find((c) => c.accountId === accountId);
      if (watched) return { accountId, tier: watched.tier, status: watched.status };
      const candidate = (await q.proposalCandidates(conn)).find((c) => c.accountId === accountId);
      if (candidate) return { accountId, tier: candidate.tier, status: candidate.status };
      const kept = (await q.payoutKeeperClients(conn)).find((c) => c.accountId === accountId);
      // Active or paused; payoutKeeperClients does not say which.
      if (kept) return { accountId, tier: kept.tier, status: null };
      return undefined;
    },

    async currentProposal(accountId): Promise<DashboardProposal | undefined> {
      // Oldest period first: the last one is the newest.
      const open = (await q.listOpenProposals(conn)).filter((p) => p.accountId === accountId).at(-1);
      if (!open) return undefined;
      // proposalsOpenOrFor returns every proposal of the period, so the signed one is there too.
      const row = (await q.proposalsOpenOrFor(conn, open.pd)).find(
        (p) => p.id === open.id && p.accountId === accountId,
      );
      if (!row || !OPEN.has(row.state)) return undefined;
      return {
        accountId,
        id: row.id,
        pd: row.pd,
        fromNode: row.fromNode,
        toNode: row.toNode,
        stake: row.stake,
        rFrom: row.rFrom,
        rTo: row.rTo,
        gainDay: row.gainDay,
        forfeit: row.forfeit,
        algo: row.algo,
        snapshotSha: row.snapshotSha,
        state: row.state,
        expiresAt: row.expiresAt,
      };
    },

    async recentExecutions(accountId, { fromPd, toPd, limit }): Promise<DashboardExecution[]> {
      const mine = (await q.shadowProposals(conn, fromPd, toPd))
        .filter((p) => p.accountId === accountId && p.state !== "open")
        .reverse(); // newest period first
      const out: DashboardExecution[] = [];
      for (const p of mine) {
        if (out.length >= limit) break;
        const e = await q.getExecution(conn, p.id);
        if (!e) continue;
        out.push({
          accountId,
          proposalId: p.id,
          pd: p.pd,
          fromNode: p.fromNode,
          toNode: p.toNode,
          stake: p.stake,
          state: p.state,
          txId: e.txId,
          result: e.result,
          confirmedPd: e.confirmedPd,
          path: e.path,
        });
      }
      return out;
    },

    async feeAssessments(accountId, { fromPd, toPd }): Promise<DashboardFeeAssessment[]> {
      // Assessments are monthly (at most one per account and calendar month), so one read per month.
      const seen = new Set<string>();
      const out: DashboardFeeAssessment[] = [];
      for (const month of monthsBetween(fromPd, toPd)) {
        const a = await q.feeAssessmentForMonth(conn, accountId, month);
        if (!a || a.accountId !== accountId || seen.has(a.id)) continue;
        seen.add(a.id);
        const c = await q.getFeeCollection(conn, a.id);
        out.push({
          accountId,
          id: a.id,
          pdFrom: a.pdFrom,
          pdTo: a.pdTo,
          extra: a.extra,
          forfeitNet: a.forfeitNet,
          fee: a.fee,
          collection: c ? { txId: c.txId, amount: c.amount, method: c.method, result: c.result } : null,
        });
      }
      return out.sort((x, y) => y.pdTo - x.pdTo || (x.id < y.id ? 1 : -1));
    },

    async allowance(accountId): Promise<DashboardAllowance | undefined> {
      // Only watched clients (paid, or with a live cap) can have an allowance on record.
      const watched = (await q.allowanceWatchClients(conn)).find((c) => c.accountId === accountId);
      if (!watched) return undefined;
      const next = (await q.nextFees(conn, [accountId])).get(accountId);
      return {
        accountId,
        cap: watched.allowanceCap,
        nextFee: next ? { assessmentId: next.assessmentId, fee: next.fee, pdTo: next.pdTo } : null,
      };
    },
  };
}
