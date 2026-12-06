/**
 * "Send this transaction at most once", for transactions built by the product's own builders (stake
 * move, payout trigger, fee pull, ledger message), which fix their own payer, valid start and node.
 * Same rules as testnet-staking/steps.ts submitStep, which builds its own frames:
 * - the step is saved as "pending" with its transaction ID BEFORE it is sent;
 * - a re-run resolves a pending step from the mirror; one that expired unseen is abandoned and rebuilt;
 * - a final step (any status) is never sent again;
 * - a precheck refusal about load, clock or funds is abandoned so a re-run retries it.
 * Dry run: the transaction is built, signed and described; nothing is sent or saved.
 */
import type { Transaction } from "@hiero-ledger/sdk";
import type { TxRecord } from "../testnet-staking/mirror.ts";
import { abandonStep, type BaseState, type TxStep } from "../testnet-staking/state.ts";
import {
  NotYetError,
  RETRYABLE_PRECHECK,
  resolvePending,
  stepRecord,
  type Session,
  type StageContext,
} from "../testnet-staking/steps.ts";
import { describeTx, type TxSummary } from "../testnet-staking/tx.ts";

export interface SendPlan {
  key: string;
  /** A frozen, signed transaction. Called only when the step has to be (re)built. */
  build: () => Promise<Transaction>;
  /** Refuses a wrongly built or signed transaction before anything is sent. */
  check?: (summary: TxSummary) => void;
}

export type SendOutcome =
  { kind: "final"; step: TxStep; record: TxRecord | undefined } | { kind: "dry-run"; summary: TxSummary };

const MIRROR_POLL_MS = 3_000;

/** Polls `read` until it returns a value or the context's mirror wait (default 120 s) runs out. */
export async function pollMirror<T>(ctx: StageContext, read: () => Promise<T | null>): Promise<T | null> {
  const deadline = ctx.now().getTime() + (ctx.mirrorWaitMs ?? 120_000);
  for (;;) {
    const v = await read();
    if (v !== null) return v;
    if (ctx.now().getTime() >= deadline) return null;
    await ctx.sleep(MIRROR_POLL_MS);
  }
}

export async function sendOnce(s: Session<BaseState>, plan: SendPlan): Promise<SendOutcome> {
  const { ctx, state } = s;
  const existing = state.steps[plan.key];
  if (existing?.status === "pending") {
    const resolved = await resolvePending(s, existing);
    if (resolved) return { kind: "final", step: resolved, record: stepRecord(resolved) };
  } else if (existing) {
    return { kind: "final", step: existing, record: stepRecord(existing) };
  }

  const tx = await plan.build();
  if (!tx.isFrozen()) throw new Error(`${plan.key}: the builder returned a transaction that is not frozen`);
  const summary = describeTx(tx);
  plan.check?.(summary);
  if (!ctx.execute) {
    ctx.log(`[dry run] ${plan.key}: would send ${summary.kind} ${summary.transactionId}`);
    return { kind: "dry-run", summary };
  }
  if (!ctx.chain) throw new Error("--execute without a chain");
  const step: TxStep = {
    key: plan.key,
    txId: summary.transactionId,
    validStart: summary.validStart,
    validDurationSeconds: summary.validDurationSeconds,
    summary,
    status: "pending",
    submittedAt: ctx.now().toISOString(),
  };
  state.steps[plan.key] = step;
  s.save();
  let outcome;
  try {
    outcome = await ctx.chain.submit(tx);
  } catch (err) {
    step.error = String(err);
    s.save();
    throw err;
  }
  ctx.log(`${plan.key}: ${step.txId} → ${outcome.status}`);
  if (!outcome.reachedConsensus && RETRYABLE_PRECHECK.has(outcome.status)) {
    abandonStep(state, plan.key, outcome.status);
    s.save();
    throw new Error(
      `${plan.key}: refused at precheck with ${outcome.status}; nothing was executed, re-run to retry`,
    );
  }
  if (!outcome.reachedConsensus) {
    step.status = outcome.status;
    step.precheck = true;
    s.save();
    return { kind: "final", step, record: undefined };
  }
  const found = await pollMirror(ctx, () => ctx.mirror.transaction(step.txId));
  if (!found) {
    step.error = `receipt ${outcome.status}; record not on the mirror yet`;
    s.save();
    throw new NotYetError(
      `${plan.key} reached consensus but the mirror has no record yet`,
      new Date(ctx.now().getTime() + 60_000),
    );
  }
  step.status = found.record.result;
  step.consensusTimestamp = found.record.consensus_timestamp;
  step.mirror = found.read;
  delete step.error;
  s.save();
  return { kind: "final", step, record: found.record };
}

/** The node to send attempt n of `key` to: rotates through the list after each abandoned attempt. */
export function nodeFor(state: BaseState, key: string, nodes: readonly string[]): string {
  const attempts = state.abandoned.filter((a) => a.key === key).length;
  const node = nodes[attempts % nodes.length];
  if (node === undefined) throw new Error("no submit node available");
  return node;
}
