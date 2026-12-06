/**
 * Gating test V7 (build plan Section 5, Phase 1): can a third party trigger a staking payout with a
 * 0-value transfer? Three accounts X are created and staked to the same node on day c, one per variant:
 *   pair     CryptoTransfer [{X,0},{Y,0}], payer Y, signed only by Y   (the test as written)
 *   single   CryptoTransfer [{X,0}],       payer Y, signed only by Y   (the repeat)
 *   tinybar  CryptoTransfer [{Y,−1},{X,+1}], payer Y                   (the fallback, as CompIt does)
 * Y is the funder. Each X gets a fresh Ed25519 key that is never stored, so nobody can sign for X and a
 * payout can only come from the trigger. One account per variant, because a payout empties the pending
 * reward until the next period: a second trigger on the same X the same day would prove nothing.
 *
 * Timing: rewards for X start with period c + 1 and are payable from 00:00 UTC on c + 2, so `trigger`
 * refuses to run before c + 2 00:05 UTC (and before the mirror shows the new period).
 */
import { z } from "zod";
import { PrivateKey } from "@hiero-ledger/sdk";
import { AccountSchema, hbarToTinybar, parseMirrorJson, periodDate, type Account } from "@restaker/core";
import { intOption, type StageOptions, type TestSpec } from "./cli.ts";
import { rewardPaidTo, type TxRecord } from "./mirror.ts";
import { engineReward } from "./predict.ts";
import { BaseStateSchema, emptyBase, isFinal, retryIfFailed, succeeded } from "./state.ts";
import {
  PreconditionError,
  SNAPSHOT_MARGIN_SECONDS,
  consensusPeriod,
  currentPeriod,
  lastRead,
  onlySigner,
  periodStart,
  rateLookup,
  readAccount,
  recordRates,
  requireFunderBalance,
  requireNotBefore,
  requireSnapshot,
  resolvePending,
  stepRecord,
  submitStep,
  type Session,
  type StageReport,
} from "./steps.ts";
import { createAccount, tinybarTransfer, zeroValueTransfer } from "./tx.ts";

export const V7_VARIANTS = ["pair", "single", "tinybar"] as const;
export type V7Variant = (typeof V7_VARIANTS)[number];

export const CREATE_MAX_FEE = hbarToTinybar(5n);
export const TRIGGER_MAX_FEE = hbarToTinybar(1n);

export const V7StateSchema = BaseStateSchema.extend({
  test: z.literal("V7"),
  nodeId: z.number().int().nonnegative(),
  stakeTinybar: z.string().regex(/^\d+$/),
  accounts: z.object({
    pair: z.string().optional(),
    single: z.string().optional(),
    tinybar: z.string().optional(),
  }),
  /** c: the latest stake_period_start among the X accounts. */
  stakedPeriod: z.number().int().optional(),
});
export type V7State = z.infer<typeof V7StateSchema>;

export function initV7(funder: string, now: Date, opts: StageOptions): V7State {
  return {
    ...emptyBase(funder, now),
    test: "V7",
    nodeId: intOption(opts, "node", 0),
    stakeTinybar: hbarToTinybar(BigInt(intOption(opts, "hbar", 10, 1))).toString(),
    accounts: {},
  };
}

const report = (
  s: Session<V7State>,
  stage: string,
  lines: string[],
  extra: Partial<StageReport> = {},
): StageReport => ({
  test: "V7",
  stage,
  executed: s.ctx.execute,
  ranAt: s.ctx.now().toISOString(),
  lines,
  evidence: {
    nodeId: s.state.nodeId,
    stakeTinybar: s.state.stakeTinybar,
    accounts: s.state.accounts,
    stakedPeriod: s.state.stakedPeriod,
  },
  ...extra,
});

export function triggerEarliest(stakedPeriod: number): Date {
  return new Date(periodStart(stakedPeriod + 2).getTime() + SNAPSHOT_MARGIN_SECONDS * 1000);
}

function funderKey(s: Session<V7State>): PrivateKey[] {
  return s.ctx.funder.key ? [s.ctx.funder.key] : [];
}

export async function v7Setup(s: Session<V7State>): Promise<StageReport> {
  const st = s.state;
  const lines: string[] = [];
  const done = V7_VARIANTS.every((v) => st.accounts[v]) && st.stakedPeriod !== undefined;
  if (done && st.stakedPeriod !== undefined) {
    return report(s, "setup", [`already set up: ${JSON.stringify(st.accounts)} on node ${st.nodeId}`], {
      next: `trigger --execute at or after ${triggerEarliest(st.stakedPeriod).toISOString()}`,
    });
  }
  const stake = BigInt(st.stakeTinybar);
  await requireFunderBalance(s, 3n * (stake + CREATE_MAX_FEE));
  const nodes = await recordRates(s, "setup");
  if (!nodes.some((n) => n.node_id === st.nodeId))
    throw new PreconditionError(`node ${st.nodeId} is not in the testnet node list`);

  for (const v of V7_VARIANTS) {
    if (st.accounts[v]) continue;
    const key = `create:${v}`;
    retryIfFailed(st, key);
    const out = await submitStep(s, {
      key,
      maxFeeTinybar: CREATE_MAX_FEE,
      memo: "restaker:v7:setup",
      // A fresh key nobody keeps: X can never sign, so any payout must come from the trigger.
      build: (f) =>
        createAccount(f, {
          key: PrivateKey.generateED25519().publicKey,
          initialBalanceTinybar: stake,
          stakedNodeId: st.nodeId,
          accountMemo: `restaker V7 ${v}`,
        }),
      signers: () => funderKey(s),
    });
    if (out.kind === "dry-run") {
      lines.push(`[dry run] ${key}: ${JSON.stringify(out.summary.create)} paid by ${out.summary.payer}`);
      continue;
    }
    const entity = out.record?.entity_id;
    if (!succeeded(out.step) || !entity)
      throw new PreconditionError(`${key} ended ${out.step.status}; re-run setup to retry`);
    st.accounts[v] = entity;
    s.save();
    lines.push(`${key}: ${entity} staked to node ${st.nodeId} (${out.step.txId})`);
  }
  if (!s.ctx.execute) return report(s, "setup", lines);

  let c = 0;
  for (const v of V7_VARIANTS) {
    const id = st.accounts[v];
    if (!id) throw new Error(`account for ${v} missing after setup`);
    const a = await readAccount(s, id, `${v} after setup`);
    if (a.staked_node_id !== st.nodeId)
      throw new PreconditionError(`${id} is staked to ${a.staked_node_id}, expected ${st.nodeId}`);
    const created = st.steps[`create:${v}`]?.consensusTimestamp;
    c = Math.max(
      c,
      a.stake_period_start ? consensusPeriod(a.stake_period_start) : 0,
      created ? consensusPeriod(created) : 0,
    );
  }
  st.stakedPeriod = c;
  s.save();
  lines.push(`staked in period ${c} (${periodDate(c)}); rewards start with ${periodDate(c + 1)}`);
  return report(s, "setup", lines, {
    next: `trigger --execute at or after ${triggerEarliest(c).toISOString()}`,
  });
}

function triggerPlan(s: Session<V7State>, v: V7Variant, x: string) {
  const y = s.ctx.funder.accountId;
  return {
    key: `trigger:${v}`,
    maxFeeTinybar: TRIGGER_MAX_FEE,
    memo: `restaker:v7:${v}`,
    build: (f: Parameters<typeof zeroValueTransfer>[0]) =>
      v === "pair"
        ? zeroValueTransfer(f, [x, y])
        : v === "single"
          ? zeroValueTransfer(f, [x])
          : tinybarTransfer(f, y, x, 1n),
    signers: () => funderKey(s),
    check: onlySigner(s.ctx.funder.publicKey.toStringDer()),
  };
}

export async function v7Trigger(s: Session<V7State>): Promise<StageReport> {
  const st = s.state;
  if (st.stakedPeriod === undefined || !V7_VARIANTS.every((v) => st.accounts[v])) {
    throw new PreconditionError("setup has not completed: run setup --execute first");
  }
  const lines: string[] = [];
  if (V7_VARIANTS.every((v) => isFinal(st.steps[`trigger:${v}`]))) {
    return report(s, "trigger", ["all three triggers already sent"], { next: "evaluate" });
  }
  requireNotBefore(
    s.ctx,
    triggerEarliest(st.stakedPeriod),
    "the trigger (X must have a full rewarded period)",
  );
  const q = await requireSnapshot(s);
  await recordRates(s, `trigger period ${q}`);
  for (const v of V7_VARIANTS) {
    const x = st.accounts[v];
    if (!x) continue;
    const key = `trigger:${v}`;
    if (isFinal(st.steps[key])) continue;
    if (!st.steps[key]) {
      const before = await readAccount(s, x, `${v} before trigger`);
      lines.push(`${v}: ${x} pending_reward ${before.pending_reward} tinybar before the trigger`);
      if (before.pending_reward === 0n)
        lines.push(`WARNING ${v}: the mirror shows no pending reward for ${x}`);
    }
    const out = await submitStep(s, triggerPlan(s, v, x));
    if (out.kind === "dry-run") {
      lines.push(
        `[dry run] ${key}: transfers ${JSON.stringify(out.summary.transfers)}, payer ${out.summary.payer}, signers ${out.summary.signers.length}`,
      );
      continue;
    }
    const paid = out.record ? rewardPaidTo(out.record, x) : 0n;
    lines.push(`${key}: ${out.step.txId} ${out.step.status}; staking reward to ${x}: ${paid} tinybar`);
  }
  s.save();
  return report(s, "trigger", lines, s.ctx.execute ? { next: "evaluate (any time now)" } : {});
}

export interface V7Case {
  variant: V7Variant;
  account: string;
  transactionId: string;
  status: string;
  precheck: boolean;
  transfers: { account: string; amount: string }[];
  signers: string[];
  payer: string;
  consensusTimestamp: string | undefined;
  pendingRewardBefore: bigint | undefined;
  paid: bigint;
  enginePrediction: bigint | undefined;
  enginePredictionMissingRates: string[];
  /** SUCCESS and a staking reward to X in the record. */
  triggered: boolean;
  matchesPending: boolean | undefined;
  matchesEngine: boolean | undefined;
}

export function v7Case(
  st: V7State,
  v: V7Variant,
  step: NonNullable<V7State["steps"][string]>,
  record: TxRecord | undefined,
  before: Account | undefined,
): V7Case {
  const x = st.accounts[v] ?? "";
  const paid = record ? rewardPaidTo(record, x) : 0n;
  let engine: { amount: bigint | undefined; missing: string[] } = { amount: undefined, missing: [] };
  if (record && before?.stake_period_start) {
    engine = engineReward(
      {
        currentPeriod: consensusPeriod(record.consensus_timestamp),
        stakePeriodStart: consensusPeriod(before.stake_period_start),
        totalStake: before.balance.balance,
        nodeId: st.nodeId,
      },
      rateLookup(st),
    );
  }
  const pending = before?.pending_reward;
  return {
    variant: v,
    account: x,
    transactionId: step.txId,
    status: step.status,
    precheck: step.precheck === true,
    transfers: step.summary.transfers ?? [],
    signers: step.summary.signers,
    payer: step.summary.payer,
    consensusTimestamp: record?.consensus_timestamp,
    pendingRewardBefore: pending,
    paid,
    enginePrediction: engine.amount,
    enginePredictionMissingRates: engine.missing,
    triggered: step.status === "SUCCESS" && paid > 0n,
    matchesPending: pending === undefined || pending === 0n ? undefined : paid === pending,
    matchesEngine: engine.amount === undefined ? undefined : paid === engine.amount,
  };
}

export interface V7Verdict {
  /** Pass rule: the [{X,0},{Y,0}] record pays X its pending reward. Undefined: X had nothing pending. */
  passed: boolean | undefined;
  zeroValuePair: boolean;
  zeroValueSingle: boolean;
  oneTinybar: boolean;
  /** The trigger method the payout keeper should use. */
  method: "zero-value-pair" | "zero-value-single" | "one-tinybar" | "none";
}

export function judgeV7(cases: readonly V7Case[]): V7Verdict {
  const ok = (v: V7Variant) => {
    const c = cases.find((k) => k.variant === v);
    return c !== undefined && c.triggered && c.matchesPending !== false;
  };
  const pair = cases.find((c) => c.variant === "pair");
  const zeroValuePair = ok("pair");
  const zeroValueSingle = ok("single");
  const oneTinybar = ok("tinybar");
  const inconclusive = !zeroValuePair && (pair?.pendingRewardBefore ?? 0n) === 0n;
  return {
    passed: inconclusive ? undefined : zeroValuePair,
    zeroValuePair,
    zeroValueSingle,
    oneTinybar,
    method: zeroValuePair
      ? "zero-value-pair"
      : zeroValueSingle
        ? "zero-value-single"
        : oneTinybar
          ? "one-tinybar"
          : "none",
  };
}

export async function v7Evaluate(s: Session<V7State>): Promise<StageReport> {
  const st = s.state;
  const cases: V7Case[] = [];
  const records: Record<string, unknown> = {};
  for (const v of V7_VARIANTS) {
    let step = st.steps[`trigger:${v}`];
    if (!step) throw new PreconditionError(`trigger:${v} was never sent: run trigger --execute first`);
    if (step.status === "pending") step = await resolvePending(s, step);
    if (!step) throw new PreconditionError(`trigger:${v} expired unseen: run trigger --execute again`);
    let record = stepRecord(step);
    if (!record && !step.precheck) {
      const found = await s.ctx.mirror.transaction(step.txId);
      record = found?.record;
      if (found) records[`${v}:refetched`] = parseMirrorJson(found.read.text);
    }
    if (step.mirror) records[v] = parseMirrorJson(step.mirror.text);
    const read = lastRead(st, `${v} before trigger`);
    const before = read ? AccountSchema.parse(parseMirrorJson(read.text)) : undefined;
    cases.push(v7Case(st, v, step, record, before));
  }
  const verdict = judgeV7(cases);
  const lines = cases.map(
    (c) =>
      `${c.variant}: ${c.transactionId} ${c.status}, paid ${c.paid} to ${c.account} (pending before ${c.pendingRewardBefore ?? "?"}, engine ${c.enginePrediction ?? "?"})`,
  );
  lines.push(
    verdict.passed === undefined
      ? "V7 INCONCLUSIVE: X had no pending reward before the trigger"
      : `V7 ${verdict.passed ? "PASS" : "FAIL"}: payout keeper method = ${verdict.method}`,
  );
  const base = report(s, "evaluate", lines);
  return {
    ...base,
    ...(verdict.passed === undefined ? {} : { passed: verdict.passed }),
    evidence: { ...base.evidence, verdict, cases, records, currentPeriod: currentPeriod(s.ctx) },
  };
}

/** Read-only: stores today's published rates (used by the engine cross-check if a trigger runs late). */
export async function v7Observe(s: Session<V7State>): Promise<StageReport> {
  const q = currentPeriod(s.ctx);
  await recordRates(s, `observe period ${q}`);
  s.save();
  const rate = rateLookup(s.state)(s.state.nodeId, q - 1);
  return report(s, "observe", [
    `node ${s.state.nodeId} rate for period ${q - 1}: ${rate ?? "not published"}`,
  ]);
}

export const V7_USAGE = `V7 on TESTNET: does a 0-value CryptoTransfer from a third party trigger a staking payout?
usage: tsx apps/agent/src/verification/v7.ts <stage> [--state FILE] [--out FILE] [--execute]
stages:
  setup     [--node N (default 0)] [--hbar H (default 10)]  create 3 accounts staked to node N (day c)
  trigger   send the three triggers; refused before c+2 00:05 UTC
  evaluate  read the records and judge (read-only)
  observe   store today's published node rates (read-only)
env: TESTNET_FUNDER_ID; with --execute also TESTNET_FUNDER_KEY (DER, testnet only)
without --execute: builds and prints the transactions, sends nothing and writes no state`;

export const V7_SPEC: TestSpec<V7State> = {
  test: "V7",
  usage: V7_USAGE,
  schema: V7StateSchema,
  init: initV7,
  options: { node: { type: "string" }, hbar: { type: "string" } },
  stages: {
    setup: { run: v7Setup, sends: true, creates: true },
    trigger: { run: v7Trigger, sends: true, creates: false },
    evaluate: { run: v7Evaluate, sends: false, creates: false },
    observe: { run: v7Observe, sends: false, creates: false },
  },
};
