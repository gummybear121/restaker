/**
 * Stage machinery shared by V2, V7 and V8: an idempotent "send this transaction once" step, the timing
 * gates that make a stage refuse to run early, and evidence reads.
 *
 * Idempotency: a step is saved as "pending" with its transaction ID BEFORE it is sent. A re-run finds
 * the outcome on the mirror; if the mirror never saw it and its valid window has passed, the attempt is
 * moved to `abandoned` and a new one is built. A final step is never sent again.
 *
 * Dry run (no --execute): transactions are built, signed when the key is present, described and
 * printed; nothing is sent and the state file is not written.
 */
import type { PrivateKey, Transaction } from "@hiero-ledger/sdk";
import {
  mirrorTimestampSeconds,
  periodOf,
  periodStartSeconds,
  type Account,
  type Period,
} from "@restaker/core";
import type { Chain } from "./chain.ts";
import type { Funder } from "./env.ts";
import { parentRecord, publishedRates, type TestnetMirror, type TxRecord } from "./mirror.ts";
import { abandonStep, rateKey, type BaseState, type StateStore, type TxStep } from "./state.ts";
import { describeTx, signWith, type TxFrame, type TxSummary } from "./tx.ts";

export class NotYetError extends Error {
  override name = "NotYetError";
  readonly earliest: Date;

  constructor(message: string, earliest: Date) {
    super(`${message}; run again at or after ${earliest.toISOString()}`);
    this.earliest = earliest;
  }
}

export class PreconditionError extends Error {
  override name = "PreconditionError";
}

export interface StageContext {
  now: () => Date;
  execute: boolean;
  mirror: TestnetMirror;
  chain: Chain | undefined;
  funder: Funder;
  log: (line: string) => void;
  sleep: (ms: number) => Promise<void>;
  /** How long to wait for a record to reach the mirror after its receipt. Default 120 s. */
  mirrorWaitMs?: number;
}

export interface StageReport {
  test: "V2" | "V7" | "V8";
  stage: string;
  executed: boolean;
  ranAt: string;
  lines: string[];
  /** What to run next, and from when. */
  next?: string;
  /** Set by evaluate stages: the pass rule's outcome; undefined when inconclusive. */
  passed?: boolean;
  evidence: Record<string, unknown>;
}

/** A state plus its store; writes happen only with --execute. */
export class Session<S extends BaseState> {
  readonly ctx: StageContext;
  readonly store: StateStore<S>;
  readonly state: S;

  constructor(ctx: StageContext, store: StateStore<S>, state: S) {
    this.ctx = ctx;
    this.store = store;
    this.state = state;
  }

  save(): void {
    if (this.ctx.execute) this.store.save(this.state, this.ctx.now());
  }
}

/** Seconds after 00:00 UTC before a stage that needs the new snapshot will run. */
export const SNAPSHOT_MARGIN_SECONDS = 300;
/** Grace after a transaction's valid window before an unseen attempt counts as never executed. */
export const EXPIRY_GRACE_SECONDS = 180;
const MIRROR_POLL_MS = 3_000;

/**
 * Precheck refusals that say nothing about the transaction under test (load, clock, funds): the attempt
 * is abandoned so a re-run retries it, instead of the refusal being recorded as the test's answer.
 */
export const RETRYABLE_PRECHECK = new Set([
  "BUSY",
  "PLATFORM_TRANSACTION_NOT_CREATED",
  "PLATFORM_NOT_ACTIVE",
  "TRANSACTION_EXPIRED",
  "INVALID_TRANSACTION_START",
  "INSUFFICIENT_PAYER_BALANCE",
  "INSUFFICIENT_TX_FEE",
]);

export const currentPeriod = (ctx: StageContext): Period => periodOf(Math.floor(ctx.now().getTime() / 1000));
export const periodStart = (period: Period): Date => new Date(periodStartSeconds(period) * 1000);
export const consensusPeriod = (consensusTimestamp: string): Period =>
  periodOf(mirrorTimestampSeconds(consensusTimestamp));

export function requireNotBefore(ctx: StageContext, earliest: Date, what: string): void {
  if (ctx.now().getTime() < earliest.getTime()) throw new NotYetError(`too early for ${what}`, earliest);
}

export function pushRead(
  state: BaseState,
  label: string,
  read: { url: string; fetchedAt: string; text: string },
): void {
  state.reads.push({ label, ...read });
}

/**
 * The snapshot for the period that ended at the last 00:00 UTC must be on the mirror before a payout
 * trigger: /network/stake must show the current period, and 5 minutes must have passed since 00:00.
 * Also checks the testnet still uses one-day periods, which every day-based gate assumes.
 */
export async function requireSnapshot(s: Session<BaseState>): Promise<Period> {
  const q = currentPeriod(s.ctx);
  requireNotBefore(
    s.ctx,
    new Date(periodStart(q).getTime() + SNAPSHOT_MARGIN_SECONDS * 1000),
    "the new period's snapshot",
  );
  const { stake, read } = await s.ctx.mirror.stake();
  pushRead(s.state, `network/stake period ${q}`, read);
  if (stake.staking_period_duration !== 1440) {
    throw new PreconditionError(
      `testnet staking period is ${stake.staking_period_duration} min, not 1440: day gates are wrong`,
    );
  }
  const mirrorPeriod = consensusPeriod(stake.staking_period.from);
  if (mirrorPeriod < q) {
    throw new NotYetError(
      `mirror still shows period ${mirrorPeriod}`,
      new Date(s.ctx.now().getTime() + 5 * 60_000),
    );
  }
  return q;
}

/** Reads /network/nodes, stores every published rate (rate for q − 1) and returns the nodes. */
export async function recordRates(s: Session<BaseState>, label: string) {
  const { nodes, reads } = await s.ctx.mirror.nodes();
  for (const r of reads) pushRead(s.state, `network/nodes ${label}`, r);
  for (const r of publishedRates(nodes)) s.state.rates[rateKey(r.nodeId, r.period)] = r.rate.toString();
  return nodes;
}

export function rateLookup(state: BaseState): (nodeId: number, period: Period) => bigint | undefined {
  return (nodeId, period) => {
    const v = state.rates[rateKey(nodeId, period)];
    return v === undefined ? undefined : BigInt(v);
  };
}

export async function readAccount(s: Session<BaseState>, id: string, label: string): Promise<Account> {
  const { account, read } = await s.ctx.mirror.account(id);
  pushRead(s.state, label, read);
  return account;
}

/** Latest stored mirror read with this label (raw text; callers parse it). */
export function lastRead(state: BaseState, label: string) {
  return state.reads.findLast((r) => r.label === label);
}

export async function requireFunderBalance(s: Session<BaseState>, neededTinybar: bigint): Promise<void> {
  const funder = await readAccount(s, s.ctx.funder.accountId, "funder before setup");
  if (funder.deleted) throw new PreconditionError(`funder ${funder.account} is deleted`);
  if (funder.balance.balance < neededTinybar) {
    throw new PreconditionError(
      `funder ${funder.account} has ${funder.balance.balance} tinybar; this stage needs at least ${neededTinybar}`,
    );
  }
}

const nodeCache = new WeakMap<StageContext, string[]>();

/**
 * Node account IDs to freeze for: the testnet mirror's node list, limited to the nodes the SDK client
 * can reach (its address book), so a body is never signed for a node the client cannot send to.
 */
export async function submitNodes(ctx: StageContext): Promise<string[]> {
  const cached = nodeCache.get(ctx);
  if (cached) return cached;
  const { nodes } = await ctx.mirror.nodes();
  const reachable = ctx.chain?.nodeAccountIds ? new Set(ctx.chain.nodeAccountIds()) : undefined;
  const ids = nodes
    .map((n) => n.node_account_id)
    .filter((id) => !reachable || reachable.has(id))
    .sort((a, b) => Number(a.split(".")[2]) - Number(b.split(".")[2]));
  if (ids.length === 0)
    throw new Error("no testnet node is both in the mirror's list and the SDK address book");
  nodeCache.set(ctx, ids);
  return ids;
}

export interface StepPlan {
  key: string;
  maxFeeTinybar: bigint;
  memo: string;
  /** Returns a frozen, unsigned transaction for the frame. */
  build: (frame: TxFrame) => Transaction;
  /** Keys that sign. Called only when the funder key is present. */
  signers: () => PrivateKey[];
  /** Refuses a wrongly built or signed transaction before anything is sent. */
  check?: (summary: TxSummary) => void;
}

export type StepOutcome =
  { kind: "final"; step: TxStep; record: TxRecord | undefined } | { kind: "dry-run"; summary: TxSummary };

export function stepRecord(step: TxStep): TxRecord | undefined {
  return step.mirror ? parentRecord(step.mirror.text) : undefined;
}

async function waitForRecord(ctx: StageContext, txId: string) {
  const deadline = ctx.now().getTime() + (ctx.mirrorWaitMs ?? 120_000);
  for (;;) {
    const found = await ctx.mirror.transaction(txId);
    if (found) return found;
    if (ctx.now().getTime() >= deadline) return null;
    await ctx.sleep(MIRROR_POLL_MS);
  }
}

function finalize(
  step: TxStep,
  found: { record: TxRecord; read: { url: string; fetchedAt: string; text: string } },
) {
  step.status = found.record.result;
  step.consensusTimestamp = found.record.consensus_timestamp;
  step.mirror = found.read;
  delete step.error;
}

/**
 * Resolves a step left pending by an earlier run, from the mirror. Returns the final step, or undefined
 * when the attempt expired unseen (moved to `abandoned`, so a new attempt may be built).
 */
export async function resolvePending(s: Session<BaseState>, step: TxStep): Promise<TxStep | undefined> {
  const found = await s.ctx.mirror.transaction(step.txId);
  if (found) {
    finalize(step, found);
    s.save();
    return step;
  }
  const expiry = new Date(
    new Date(step.validStart).getTime() + (step.validDurationSeconds + EXPIRY_GRACE_SECONDS) * 1000,
  );
  if (s.ctx.now().getTime() < expiry.getTime()) {
    throw new NotYetError(`${step.key} (${step.txId}) may still be in flight`, expiry);
  }
  abandonStep(s.state, step.key, "expired-unseen");
  s.save();
  return undefined;
}

/** Sends one transaction at most once (see the module comment). */
export async function submitStep(s: Session<BaseState>, plan: StepPlan): Promise<StepOutcome> {
  const { ctx, state } = s;
  const existing = state.steps[plan.key];
  if (existing?.status === "pending") {
    const resolved = await resolvePending(s, existing);
    if (resolved) return { kind: "final", step: resolved, record: stepRecord(resolved) };
  } else if (existing) {
    return { kind: "final", step: existing, record: stepRecord(existing) };
  }

  const validStart = new Date(ctx.now().getTime() - 5_000);
  const tx = plan.build({
    payer: ctx.funder.accountId,
    validStart,
    nodeAccountIds: await submitNodes(ctx),
    maxFeeTinybar: plan.maxFeeTinybar,
    memo: plan.memo,
  });
  if (ctx.funder.key) await signWith(tx, plan.signers());
  const summary = describeTx(tx);
  if (ctx.funder.key) plan.check?.(summary);
  if (!ctx.execute) {
    ctx.log(`[dry run] ${plan.key}: would send ${summary.kind} ${summary.transactionId}`);
    return { kind: "dry-run", summary };
  }
  if (!ctx.chain) throw new Error("--execute without a chain");
  const step: TxStep = {
    key: plan.key,
    txId: summary.transactionId,
    validStart: validStart.toISOString(),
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
  const found = await waitForRecord(ctx, step.txId);
  if (!found) {
    step.error = `receipt ${outcome.status}; record not on the mirror yet`;
    s.save();
    throw new NotYetError(
      `${plan.key} reached consensus but the mirror has no record yet`,
      new Date(ctx.now().getTime() + 60_000),
    );
  }
  finalize(step, found);
  s.save();
  return { kind: "final", step, record: found.record };
}

/** Guard for V7: the payer's key is the only signature on the transaction. */
export function onlySigner(publicKeyDer: string): (summary: TxSummary) => void {
  return (summary) => {
    if (summary.signers.length !== 1 || summary.signers[0] !== publicKeyDer) {
      throw new Error(
        `expected exactly one signature (${publicKeyDer}); found [${summary.signers.join(", ")}]`,
      );
    }
  };
}
