import { createHmac } from "node:crypto";
import type { Account, AccountUpdate, OpenProposal, ReconcileOutcome } from "@restaker/core";
import {
  accountUpdates,
  encodeLedgerMessage,
  MirrorTransactionsPageSchema,
  parseMirrorJson,
  periodStartSeconds,
  reconcileProposal,
} from "@restaker/core";
import type { CloseResult, Db, OpenProposalRow, ProposalClose } from "@restaker/db";
import { closeProposal, listOpenProposals } from "@restaker/db";
import type { Mirror } from "@restaker/hedera";
import { fetchAccount } from "@restaker/hedera";

/**
 * Hourly reconciler (build plan Phase 2 task D, Section 4.5 `reconcile` at :10). For every open or
 * signed proposal it reads the account and its CRYPTOUPDATEACCOUNT transactions from the mirror,
 * lets core's reconcileProposal decide, and closes the proposal in one database transaction:
 * - executed (our memo, or a manual move onto the target): an executions row with the confirmed
 *   result and period, path direct, schedule or manual, plus a queued `move_executed` message;
 * - expired or failed after the signing window (failed also records the failed attempt);
 * - rejected when the holder moved elsewhere or deleted the account (kept in the audit log).
 * Open, unexplained and needs-data outcomes write nothing and are retried next hour.
 */

export interface ReconcileStore {
  listOpenProposals(): Promise<OpenProposalRow[]>;
  closeProposal(c: ProposalClose): Promise<CloseResult>;
}

export function dbReconcileStore(db: Db): ReconcileStore {
  return {
    listOpenProposals: () => listOpenProposals(db),
    closeProposal: (c) => closeProposal(db, c),
  };
}

/**
 * How a holder appears in the public ledger: the account ID, or a salted hash when they opted in.
 * Must throw rather than fall back to the account ID when it cannot hash.
 */
export type HolderRef = (accountId: string, optHashInLedger: boolean) => string;

/** `h:` + the first 32 hex of HMAC-SHA256(salt, account ID); the ledger schema accepts 16 to 64. */
export function saltedHolderRef(salt: string): HolderRef {
  if (salt.length < 16) throw new Error("the ledger holder salt must be at least 16 characters");
  return (accountId, optHash) =>
    optHash ? `h:${createHmac("sha256", salt).update(accountId).digest("hex").slice(0, 32)}` : accountId;
}

/** For deployments without a salt: publishes account IDs and refuses holders who opted into a hash. */
export const accountIdHolderRef: HolderRef = (accountId, optHash) => {
  if (optHash) throw new Error(`${accountId} opted into a salted hash but no ledger salt is configured`);
  return accountId;
};

export interface ReconcileDeps {
  mirror: Mirror;
  store: ReconcileStore;
  holderRef: HolderRef;
  /** audit_log.actor; default "agent:reconcile". */
  actor?: string;
}

export function accountUpdatesPath(accountId: string, fromSeconds: number): string {
  if (!/^\d+\.\d+\.\d+$/.test(accountId)) throw new Error(`account ID must be in 0.0.x form: ${accountId}`);
  return (
    `/api/v1/transactions?account.id=${accountId}&transactiontype=CRYPTOUPDATEACCOUNT` +
    `&timestamp=gte:${fromSeconds}.000000000&order=asc&limit=100`
  );
}

/** Every CRYPTOUPDATEACCOUNT of the account (successful or not) from `fromSeconds` on. */
export async function fetchAccountUpdates(
  mirror: Mirror,
  accountId: string,
  fromSeconds: number,
): Promise<AccountUpdate[]> {
  const pages = await mirror.getAllPages(accountUpdatesPath(accountId, fromSeconds));
  return pages.flatMap((p) =>
    accountUpdates(MirrorTransactionsPageSchema.parse(parseMirrorJson(p.text)).transactions),
  );
}

export interface ClosedProposal {
  proposalId: string;
  state: ProposalClose["state"];
  path?: "direct" | "schedule" | "manual";
  tx?: string;
  /** The move_executed message id, when one was queued. */
  ledgerMsgId?: string;
  result: CloseResult;
}

export interface ReconcileReport {
  at: string;
  proposals: number;
  closed: ClosedProposal[];
  open: string[];
  unexplained: { proposalId: string; stakedNodeId: number | null }[];
  needsData: { proposalId: string; need: "account" | "transactions" }[];
  errors: { accountId: string; proposalId?: string; error: string }[];
}

const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));

const txDetail = (u: AccountUpdate) => ({
  tx: u.transactionId,
  at: u.consensusTimestamp,
  result: u.result,
  scheduled: u.scheduled,
});

/** Turns a closing outcome into the store write; undefined for outcomes that leave the proposal. */
export function closeFor(outcome: ReconcileOutcome, actor: string): ProposalClose | undefined {
  switch (outcome.kind) {
    case "executed":
      return {
        proposalId: outcome.proposalId,
        state: "executed",
        execution: {
          txId: outcome.tx.transactionId,
          result: outcome.tx.result,
          confirmedPd: outcome.confirmedPd,
          path: outcome.path,
        },
        ledger: { msgId: outcome.event.id, payload: encodeLedgerMessage(outcome.event) },
        audit: {
          actor,
          detail: {
            memo: outcome.memo,
            consensusTimestamp: outcome.tx.consensusTimestamp,
            firstRewardedPeriod: outcome.firstRewardedPeriod,
            firstPayablePeriod: outcome.firstPayablePeriod,
          },
        },
      };
    case "expired": {
      const lastFailed = outcome.failedAttempts.at(-1);
      return {
        proposalId: outcome.proposalId,
        state: outcome.state,
        ...(outcome.state === "failed" && lastFailed
          ? {
              execution: {
                txId: lastFailed.transactionId,
                result: lastFailed.result,
                confirmedPd: null,
                path: lastFailed.scheduled ? "schedule" : "direct",
              },
            }
          : {}),
        audit: {
          actor,
          detail: {
            failedAttempts: outcome.failedAttempts.map(txDetail),
            ...(outcome.manualMove
              ? {
                  lateManualMove: {
                    toNode: outcome.manualMove.toNode,
                    ...(outcome.manualMove.tx ? txDetail(outcome.manualMove.tx) : {}),
                  },
                }
              : {}),
          },
        },
      };
    }
    case "superseded":
      return {
        proposalId: outcome.proposalId,
        state: "rejected",
        audit: {
          actor,
          detail: {
            reason: outcome.reason,
            manualMove: {
              path: "manual",
              toNode: outcome.manualMove.toNode,
              ...(outcome.manualMove.tx ? txDetail(outcome.manualMove.tx) : {}),
            },
          },
        },
      };
    default:
      return undefined;
  }
}

/** One hourly pass. Reads every account once, then decides and closes its proposals. */
export async function runReconcile(deps: ReconcileDeps, opts: { now: Date }): Promise<ReconcileReport> {
  const actor = deps.actor ?? "agent:reconcile";
  const now = Math.floor(opts.now.getTime() / 1000);
  const rows = await deps.store.listOpenProposals();
  const report: ReconcileReport = {
    at: opts.now.toISOString(),
    proposals: rows.length,
    closed: [],
    open: [],
    unexplained: [],
    needsData: [],
    errors: [],
  };

  const byAccount = new Map<string, OpenProposalRow[]>();
  for (const r of rows) byAccount.set(r.accountId, [...(byAccount.get(r.accountId) ?? []), r]);

  for (const [accountId, props] of byAccount) {
    // Account first, then its transactions: an update that moved the account is then always listed.
    let account: Account;
    let updates: AccountUpdate[];
    try {
      account = (await fetchAccount(deps.mirror, accountId)).account;
      const from = periodStartSeconds(Math.min(...props.map((p) => p.pd)));
      updates = await fetchAccountUpdates(deps.mirror, accountId, from);
    } catch (e) {
      report.errors.push({ accountId, error: errorText(e) });
      continue;
    }

    for (const row of props) {
      try {
        const proposal: OpenProposal = {
          id: row.id,
          pd: row.pd,
          accountId: row.accountId,
          fromNode: row.fromNode,
          toNode: row.toNode,
          state: row.state,
          expiresAt: Math.floor(row.expiresAt.getTime() / 1000),
          ledgerHolder: deps.holderRef(row.accountId, row.optHashInLedger),
        };
        const outcome = reconcileProposal(proposal, account, updates, now);
        const close = closeFor(outcome, actor);
        if (close) {
          const result = await deps.store.closeProposal(close);
          report.closed.push({
            proposalId: row.id,
            state: close.state,
            ...(close.execution ? { path: close.execution.path, tx: close.execution.txId } : {}),
            ...(close.ledger ? { ledgerMsgId: close.ledger.msgId } : {}),
            result,
          });
        } else if (outcome.kind === "open") report.open.push(row.id);
        else if (outcome.kind === "unexplained")
          report.unexplained.push({ proposalId: row.id, stakedNodeId: outcome.stakedNodeId });
        else if (outcome.kind === "needs-data")
          report.needsData.push({ proposalId: row.id, need: outcome.need });
      } catch (e) {
        report.errors.push({ accountId, proposalId: row.id, error: errorText(e) });
      }
    }
  }
  return report;
}
