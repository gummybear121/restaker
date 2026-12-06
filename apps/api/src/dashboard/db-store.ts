import type { HolderAlert } from "@restaker/core";
import type { Db } from "@restaker/db";
import * as db from "@restaker/db";
import type { DashboardStore } from "./routes.ts";

/**
 * The dashboard's reads over packages/db's per-account queries (holder-reads.ts, holder-alerts-store.ts,
 * allowance-store.ts nextFees): each is one indexed query on the account.
 */
export type DashboardDbQueries = Pick<
  typeof db,
  | "clientByAccount"
  | "openProposalFor"
  | "executionsFor"
  | "feeAssessmentsFor"
  | "nextFees"
  | "holderAlertsFor"
  | "acknowledgeHolderAlert"
>;

export function createDbDashboardStore(conn: Db, q: DashboardDbQueries = db): DashboardStore {
  return {
    async client(accountId) {
      const c = await q.clientByAccount(conn, accountId);
      if (!c) return undefined;
      return {
        accountId: c.accountId,
        tier: c.tier,
        status: c.status,
        allowanceCap: c.allowanceCap,
        allowanceRemaining: c.allowanceRemaining,
        allowanceSeenAt: c.allowanceSeenAt,
        // The IP country stays in the database.
        consent: c.consent
          ? {
              termsVersion: c.consent.termsVersion,
              residencyDeclared: c.consent.residencyDeclared,
              ts: c.consent.ts,
            }
          : null,
      };
    },

    async currentProposal(accountId) {
      const p = await q.openProposalFor(conn, accountId);
      if (!p) return undefined;
      // Column by column, so a column added to proposals later is not sent without a decision.
      return {
        accountId: p.accountId,
        id: p.id,
        pd: p.pd,
        fromNode: p.fromNode,
        toNode: p.toNode,
        stake: p.stake,
        rFrom: p.rFrom,
        rTo: p.rTo,
        gainDay: p.gainDay,
        forfeit: p.forfeit,
        algo: p.algo,
        snapshotSha: p.snapshotSha,
        state: p.state,
        expiresAt: p.expiresAt,
      };
    },

    async recentExecutions(accountId, { sincePd, limit }) {
      const rows = await q.executionsFor(conn, accountId, sincePd, limit);
      return rows.map((e) => ({
        accountId: e.accountId,
        proposalId: e.proposalId,
        pd: e.pd,
        fromNode: e.fromNode,
        toNode: e.toNode,
        stake: e.stake,
        state: e.state,
        txId: e.txId,
        result: e.result,
        confirmedPd: e.confirmedPd,
        path: e.path,
      }));
    },

    async feeAssessments(accountId, { sincePd }) {
      const rows = await q.feeAssessmentsFor(conn, accountId, sincePd);
      return rows.map((a) => ({
        accountId: a.accountId,
        id: a.id,
        pdFrom: a.pdFrom,
        pdTo: a.pdTo,
        extra: a.extra,
        forfeitNet: a.forfeitNet,
        fee: a.fee,
        collection: a.collection && {
          txId: a.collection.txId,
          amount: a.collection.amount,
          method: a.collection.method,
          result: a.collection.result,
        },
      }));
    },

    async nextFee(accountId) {
      const next = (await q.nextFees(conn, [accountId])).get(accountId);
      return next && { accountId, ...next };
    },

    async alerts(accountId, { sincePd, limit }) {
      const rows = await q.holderAlertsFor<HolderAlert>(conn, accountId, { sincePd, limit });
      return rows.map((r) => ({
        accountId: r.accountId,
        id: r.id,
        acknowledgedAt: r.acknowledgedAt,
        alert: r.payload,
      }));
    },

    async acknowledgeAlert(accountId, id, at) {
      return q.acknowledgeHolderAlert(conn, accountId, id, at);
    },
  };
}
