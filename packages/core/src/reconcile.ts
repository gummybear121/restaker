import { z } from "zod";
import { base64ToBytes } from "./base64.ts";
import type { LedgerMessage } from "./ledger/messages.ts";
import type { Account } from "./mirror/schemas.ts";
import { STAKE_MOVE_MEMO } from "./stake-move.ts";
import type { Period } from "./units.ts";
import { mirrorTimestampSeconds, periodOf, periodStartSeconds } from "./units.ts";

/**
 * Reconciler decisions (build plan Section 5, Phase 2 task D). Pure: the caller reads the mirror and
 * writes the results. Compares each open proposal with the account's latest mirror state and, when
 * the staked node changed, with its CRYPTOUPDATEACCOUNT transactions since the proposal's period.
 */

/** Prefix of the per-proposal move memo `restaker:move:<id>` (task C1). */
export const MOVE_MEMO_PREFIX = "restaker:move:";

/** The proposals.state enum. The reconciler only moves open or signed proposals out of those states. */
export type ProposalState = "open" | "signed" | "executed" | "expired" | "rejected" | "failed";
/** The executions.path enum: direct and schedule are Restaker-built moves; manual is anything else. */
export type ExecutionPath = "direct" | "schedule" | "manual";

/** The proposals columns the reconciler reads. */
export interface OpenProposal {
  id: string;
  /** Period the proposal was made for (proposals.pd). Transactions before its 00:00 UTC are ignored. */
  pd: Period;
  accountId: string;
  /** Node the account was on when proposed; null if it was not node-staked. */
  fromNode: number | null;
  toNode: number;
  state: "open" | "signed";
  /** proposals.expires_at as unix seconds. */
  expiresAt: number;
  /** How the holder appears in the public ledger (account ID or salted hash); defaults to accountId. */
  ledgerHolder?: string;
}

const mirrorTimestamp = z.string().regex(/^\d+\.\d{9}$/);
const entityId = z.string().regex(/^\d+\.\d+\.\d+$/);

/** One element of GET /api/v1/transactions → transactions[] (the fields the reconciler reads). */
export const MirrorTransactionSchema = z.object({
  consensus_timestamp: mirrorTimestamp,
  transaction_id: z.string().regex(/^\d+\.\d+\.\d+-\d+-\d+$/),
  name: z.string(),
  result: z.string(),
  memo_base64: z.string().nullable(),
  scheduled: z.boolean(),
  entity_id: entityId.nullable(),
});
export type MirrorTransaction = z.infer<typeof MirrorTransactionSchema>;

export const MirrorTransactionsPageSchema = z.object({
  transactions: z.array(MirrorTransactionSchema),
  links: z.object({ next: z.string().nullable() }),
});

/** A CRYPTOUPDATEACCOUNT transaction with its memo decoded. */
export interface AccountUpdate {
  transactionId: string;
  /** Mirror "seconds.nanoseconds". */
  consensusTimestamp: string;
  /** The updated account (mirror entity_id). */
  accountId: string;
  result: string;
  memo: string;
  scheduled: boolean;
}

/**
 * The account updates in a mirror transactions list. Other transaction types are dropped: the
 * account.id filter also returns transfers and transactions the account only paid for.
 */
export function accountUpdates(transactions: readonly MirrorTransaction[]): AccountUpdate[] {
  const out: AccountUpdate[] = [];
  for (const t of transactions) {
    if (t.name !== "CRYPTOUPDATEACCOUNT" || t.entity_id === null) continue;
    out.push({
      transactionId: t.transaction_id,
      consensusTimestamp: t.consensus_timestamp,
      accountId: t.entity_id,
      result: t.result,
      memo: t.memo_base64 ? new TextDecoder().decode(base64ToBytes(t.memo_base64)) : "",
      scheduled: t.scheduled,
    });
  }
  return out;
}

/** Which Restaker memo a transaction carries for a proposal: its own ID, the generic v1 memo, or none. */
export type MemoMatch = "proposal-id" | "v1" | "none";

export function moveMemoMatch(memo: string, proposalId: string): MemoMatch {
  if (memo === STAKE_MOVE_MEMO) return "v1";
  if (memo === `${MOVE_MEMO_PREFIX}${proposalId}`) return "proposal-id";
  return "none";
}

export type MoveExecutedEvent = Extract<LedgerMessage, { t: "move_executed" }>;

/** An account change made outside Restaker that ended the proposal. */
export interface ManualMove {
  /** Node the account is on now; null when it is unstaked, staked to an account, or deleted. */
  toNode: number | null;
  tx: AccountUpdate | undefined;
}

export type ReconcileOutcome =
  | {
      kind: "executed";
      proposalId: string;
      state: "executed";
      path: ExecutionPath;
      memo: MemoMatch;
      tx: AccountUpdate;
      /** executions.confirmed_pd: the period of the consensus timestamp (day D, forfeited). */
      confirmedPd: Period;
      /** D + 1: the first period the new node rewards. */
      firstRewardedPeriod: Period;
      /** D + 2: the first period in which a trigger pays that reward. */
      firstPayablePeriod: Period;
      event: MoveExecutedEvent;
    }
  | { kind: "open"; proposalId: string; state: "open" | "signed"; failedAttempts: AccountUpdate[] }
  | {
      kind: "expired";
      proposalId: string;
      /** failed when a Restaker-built move was submitted and failed, expired otherwise. */
      state: "expired" | "failed";
      failedAttempts: AccountUpdate[];
      /** The account moved after the expiry. */
      manualMove: ManualMove | undefined;
    }
  | {
      kind: "superseded";
      proposalId: string;
      state: "rejected";
      reason: "moved-elsewhere" | "account-deleted";
      manualMove: ManualMove;
    }
  /** The caller must supply the missing input and reconcile this proposal again. */
  | { kind: "needs-data"; proposalId: string; need: "account" | "transactions" }
  /** staked_node_id changed but no successful update is in the window; state is left unchanged. */
  | { kind: "unexplained"; proposalId: string; stakedNodeId: number | null };

export interface ReconcileInput {
  proposals: readonly OpenProposal[];
  /** Latest mirror account state, by account ID. */
  accounts: ReadonlyMap<string, Account>;
  /** The account's CRYPTOUPDATEACCOUNT transactions from the proposal's period on, by account ID. */
  updates?: ReadonlyMap<string, readonly AccountUpdate[]>;
  /** Unix seconds. */
  now: number;
}

export interface ReconcileResult {
  outcomes: ReconcileOutcome[];
  events: MoveExecutedEvent[];
}

/** Hedera's "not staked" node sentinel, used as `from` in the ledger when fromNode is null. */
const NOT_STAKED_NODE = -1;
const SUCCESS = "SUCCESS";

/** Total order on mirror timestamps ("seconds.nanos", nanos always 9 digits). */
function tsKey(ts: string): bigint {
  return BigInt(ts.replace(".", ""));
}

function byConsensus(a: AccountUpdate, b: AccountUpdate): number {
  const ka = tsKey(a.consensusTimestamp);
  const kb = tsKey(b.consensusTimestamp);
  return ka < kb ? -1 : ka > kb ? 1 : 0;
}

function executed(
  p: OpenProposal,
  tx: AccountUpdate,
  path: ExecutionPath,
  memo: MemoMatch,
): Extract<ReconcileOutcome, { kind: "executed" }> {
  const seconds = mirrorTimestampSeconds(tx.consensusTimestamp);
  const confirmedPd = periodOf(seconds);
  const holder = p.ledgerHolder ?? p.accountId;
  return {
    kind: "executed",
    proposalId: p.id,
    state: "executed",
    path,
    memo,
    tx,
    confirmedPd,
    firstRewardedPeriod: confirmedPd + 1,
    firstPayablePeriod: confirmedPd + 2,
    event: {
      p: "restaker",
      v: 1,
      t: "move_executed",
      id: `move_executed:${p.id}`,
      pd: confirmedPd,
      ts: new Date(seconds * 1000).toISOString(),
      c: holder,
      from: p.fromNode ?? NOT_STAKED_NODE,
      to: p.toNode,
      // A transaction ID starts with the payer's account, so it is not published for hashed holders.
      ...(holder === p.accountId ? { tx: tx.transactionId } : {}),
      dec: p.id,
    },
  };
}

/**
 * Decides one proposal. In order:
 * 1. a successful update carrying our memo between the proposal's period start and its expiry →
 *    executed, path direct (or schedule when the mirror marks it scheduled);
 * 2. the account deleted → superseded;
 * 3. still on fromNode → open, or expired after expiresAt (failed if our move was tried and failed);
 * 4. on toNode without our memo → executed with path manual if the latest successful update is at
 *    or before the expiry, otherwise expired with the late manual move;
 * 5. on any other node → superseded, or expired if the change came after the expiry.
 * Cases 4 and 5 need the account's updates; without them the outcome is needs-data.
 */
export function reconcileProposal(
  p: OpenProposal,
  account: Account | undefined,
  updates: readonly AccountUpdate[] | undefined,
  now: number,
): ReconcileOutcome {
  if (!account) return { kind: "needs-data", proposalId: p.id, need: "account" };

  const windowStart = BigInt(periodStartSeconds(p.pd)) * 1_000_000_000n;
  const expiry = BigInt(p.expiresAt) * 1_000_000_000n;
  const inWindow = [...(updates ?? [])]
    .filter((u) => u.accountId === p.accountId && tsKey(u.consensusTimestamp) >= windowStart)
    .sort(byConsensus);
  const ours = inWindow.filter(
    (u) => tsKey(u.consensusTimestamp) <= expiry && moveMemoMatch(u.memo, p.id) !== "none",
  );
  const oursOk = ours.find((u) => u.result === SUCCESS);
  if (oursOk)
    return executed(p, oursOk, oursOk.scheduled ? "schedule" : "direct", moveMemoMatch(oursOk.memo, p.id));
  const failedAttempts = ours.filter((u) => u.result !== SUCCESS);
  const latestOk = inWindow.filter((u) => u.result === SUCCESS).at(-1);
  const expired = now > p.expiresAt;

  if (account.deleted) {
    return {
      kind: "superseded",
      proposalId: p.id,
      state: "rejected",
      reason: "account-deleted",
      manualMove: { toNode: null, tx: latestOk },
    };
  }

  const current = account.staked_node_id;
  if (current === p.fromNode) {
    if (!expired) return { kind: "open", proposalId: p.id, state: p.state, failedAttempts };
    return {
      kind: "expired",
      proposalId: p.id,
      state: failedAttempts.length > 0 ? "failed" : "expired",
      failedAttempts,
      manualMove: undefined,
    };
  }

  if (!updates) return { kind: "needs-data", proposalId: p.id, need: "transactions" };
  if (!latestOk) return { kind: "unexplained", proposalId: p.id, stakedNodeId: current };
  const late = tsKey(latestOk.consensusTimestamp) > expiry;

  if (late) {
    return {
      kind: "expired",
      proposalId: p.id,
      state: failedAttempts.length > 0 ? "failed" : "expired",
      failedAttempts,
      manualMove: { toNode: current, tx: latestOk },
    };
  }
  if (current === p.toNode) return executed(p, latestOk, "manual", "none");
  return {
    kind: "superseded",
    proposalId: p.id,
    state: "rejected",
    reason: "moved-elsewhere",
    manualMove: { toNode: current, tx: latestOk },
  };
}

/** Reconciles every proposal, in input order, and collects the move_executed events. */
export function reconcile(input: ReconcileInput): ReconcileResult {
  const outcomes = input.proposals.map((p) =>
    reconcileProposal(p, input.accounts.get(p.accountId), input.updates?.get(p.accountId), input.now),
  );
  const events = outcomes.flatMap((o) => (o.kind === "executed" ? [o.event] : []));
  return { outcomes, events };
}
