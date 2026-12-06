/**
 * Gating test V8 (build plan Section 5, Phase 1): does the switch day pay on the old node?
 * One account Z, staked to node A at creation (day s). Its key is the funder's public key, so the same
 * env key can move it later and nothing new is ever stored. The funder pays every fee, so Z's balance
 * changes only by rewards and 1-tinybar triggers, and its whole-HBAR stake stays constant.
 *
 *   setup     day s           create Z staked to A
 *   move      day D ≥ s + 2, 11:00–13:00 UTC   CryptoUpdate Z → node B (pays s+1 … D−1 on A)
 *   trigger   D+1, D+2, D+3 after 00:05 UTC     1-tinybar funder → Z (each records the published rates)
 *   evaluate  after the third trigger            Σ staking_reward_transfers vs the engine, both readings
 */
import { z } from "zod";
import type { PrivateKey } from "@hiero-ledger/sdk";
import {
  AccountSchema,
  hbarToTinybar,
  parseMirrorJson,
  periodDate,
  wholeHbar,
  type Account,
} from "@restaker/core";
import { intOption, type StageOptions, type TestSpec } from "./cli.ts";
import { EnvError } from "./env.ts";
import { rewardPaidTo } from "./mirror.ts";
import { engineReward, judgeV8, predictV8 } from "./predict.ts";
import { BaseStateSchema, emptyBase, retryIfFailed, succeeded, type TxStep } from "./state.ts";
import {
  NotYetError,
  PreconditionError,
  SNAPSHOT_MARGIN_SECONDS,
  consensusPeriod,
  currentPeriod,
  lastRead,
  periodStart,
  rateLookup,
  readAccount,
  recordRates,
  requireFunderBalance,
  requireNotBefore,
  requireSnapshot,
  stepRecord,
  submitStep,
  type Session,
  type StageReport,
} from "./steps.ts";
import { createAccount, moveStake, tinybarTransfer } from "./tx.ts";

export const V8_TRIGGERS = 3;
/** The move goes out at about 12:00 UTC: accepted from 11:00 to 13:00 UTC. */
export const MOVE_WINDOW_UTC_HOURS = [11, 13] as const;
const CREATE_MAX_FEE = hbarToTinybar(5n);
const SMALL_MAX_FEE = hbarToTinybar(1n);

export const V8StateSchema = BaseStateSchema.extend({
  test: z.literal("V8"),
  nodeA: z.number().int().nonnegative(),
  nodeB: z.number().int().nonnegative(),
  stakeTinybar: z.string().regex(/^\d+$/),
  account: z.string().optional(),
  /** s: Z's stake_period_start after creation. */
  stakedPeriod: z.number().int().optional(),
  /** D: the period the move reached consensus in. */
  movePeriod: z.number().int().optional(),
  /** Completed triggers, in order. */
  triggers: z.array(z.object({ key: z.string(), period: z.number().int() })),
});
export type V8State = z.infer<typeof V8StateSchema>;

export function initV8(funder: string, now: Date, opts: StageOptions): V8State {
  const nodeA = intOption(opts, "node-a", 0);
  const nodeB = intOption(opts, "node-b", 3);
  if (nodeA === nodeB) throw new EnvError("--node-a and --node-b must differ");
  return {
    ...emptyBase(funder, now),
    test: "V8",
    nodeA,
    nodeB,
    stakeTinybar: hbarToTinybar(BigInt(intOption(opts, "hbar", 100, 1))).toString(),
    triggers: [],
  };
}

const report = (
  s: Session<V8State>,
  stage: string,
  lines: string[],
  extra: Partial<StageReport> = {},
): StageReport => {
  const st = s.state;
  return {
    test: "V8",
    stage,
    executed: s.ctx.execute,
    ranAt: s.ctx.now().toISOString(),
    lines,
    evidence: {
      nodeA: st.nodeA,
      nodeB: st.nodeB,
      stakeTinybar: st.stakeTinybar,
      account: st.account,
      stakedPeriod: st.stakedPeriod,
      movePeriod: st.movePeriod,
      triggers: st.triggers,
    },
    ...extra,
  };
};

const keys = (s: Session<V8State>): PrivateKey[] => (s.ctx.funder.key ? [s.ctx.funder.key] : []);
const HOUR_MS = 3_600_000;

/** Earliest moment the move may go out: D = s + 2 at 11:00 UTC. */
export function moveEarliest(stakedPeriod: number): Date {
  return new Date(periodStart(stakedPeriod + 2).getTime() + MOVE_WINDOW_UTC_HOURS[0] * HOUR_MS);
}

export function triggerEarliest(afterPeriod: number): Date {
  return new Date(periodStart(afterPeriod + 1).getTime() + SNAPSHOT_MARGIN_SECONDS * 1000);
}

export async function v8Setup(s: Session<V8State>): Promise<StageReport> {
  const st = s.state;
  if (st.account && st.stakedPeriod !== undefined) {
    return report(s, "setup", [`already set up: ${st.account} staked to node ${st.nodeA}`], {
      next: `move --execute between ${moveEarliest(st.stakedPeriod).toISOString()} and 13:00 UTC that day`,
    });
  }
  const stake = BigInt(st.stakeTinybar);
  await requireFunderBalance(s, stake + CREATE_MAX_FEE + 4n * SMALL_MAX_FEE);
  const nodes = await recordRates(s, "setup");
  for (const n of [st.nodeA, st.nodeB]) {
    if (!nodes.some((x) => x.node_id === n))
      throw new PreconditionError(`node ${n} is not in the testnet node list`);
  }
  const lines: string[] = [];
  if (!st.account) {
    retryIfFailed(st, "create:z");
    const out = await submitStep(s, {
      key: "create:z",
      maxFeeTinybar: CREATE_MAX_FEE,
      memo: "restaker:v8:setup",
      // Z's key is the funder's key: the move on day D is signed by the same env key, nothing is stored.
      build: (f) =>
        createAccount(f, {
          key: s.ctx.funder.publicKey,
          initialBalanceTinybar: stake,
          stakedNodeId: st.nodeA,
          accountMemo: "restaker V8",
        }),
      signers: () => keys(s),
    });
    if (out.kind === "dry-run") {
      lines.push(
        `[dry run] create:z: ${JSON.stringify(out.summary.create)}${s.ctx.funder.placeholder ? " (placeholder key: no TESTNET_FUNDER_KEY)" : ""}`,
      );
      return report(s, "setup", lines);
    }
    const entity = out.record?.entity_id;
    if (!succeeded(out.step) || !entity)
      throw new PreconditionError(`create:z ended ${out.step.status}; re-run setup to retry`);
    st.account = entity;
    s.save();
    lines.push(`create:z: ${entity} staked to node ${st.nodeA} (${out.step.txId})`);
  }
  const a = await readAccount(s, st.account, "after setup");
  if (a.staked_node_id !== st.nodeA)
    throw new PreconditionError(`${st.account} is staked to ${a.staked_node_id}, expected ${st.nodeA}`);
  const created = st.steps["create:z"]?.consensusTimestamp;
  st.stakedPeriod = Math.max(
    a.stake_period_start ? consensusPeriod(a.stake_period_start) : 0,
    created ? consensusPeriod(created) : 0,
  );
  s.save();
  lines.push(`staked in period ${st.stakedPeriod} (${periodDate(st.stakedPeriod)})`);
  return report(s, "setup", lines, {
    next: `move --execute on ${periodDate(st.stakedPeriod + 2)} between 11:00 and 13:00 UTC (or a later day, same hours)`,
  });
}

function requireMoveWindow(s: Session<V8State>, stakedPeriod: number): void {
  requireNotBefore(s.ctx, moveEarliest(stakedPeriod), "the move (Z must be staked to A for 2+ days)");
  const now = s.ctx.now();
  const dayStart = periodStart(currentPeriod(s.ctx)).getTime();
  const [from, to] = MOVE_WINDOW_UTC_HOURS;
  if (now.getTime() < dayStart + from * HOUR_MS) {
    throw new NotYetError("the move goes out at about 12:00 UTC", new Date(dayStart + from * HOUR_MS));
  }
  if (now.getTime() >= dayStart + to * HOUR_MS) {
    throw new NotYetError(
      "past 13:00 UTC: move tomorrow at about 12:00 UTC",
      new Date(dayStart + 24 * HOUR_MS + from * HOUR_MS),
    );
  }
}

export async function v8Move(s: Session<V8State>): Promise<StageReport> {
  const st = s.state;
  if (!st.account || st.stakedPeriod === undefined)
    throw new PreconditionError("setup has not completed: run setup --execute first");
  const account = st.account;
  const lines: string[] = [];
  if (succeeded(st.steps["move"]) && st.movePeriod !== undefined) {
    return report(s, "move", [`already moved in period ${st.movePeriod}`], {
      next: `trigger --execute at or after ${triggerEarliest(st.movePeriod).toISOString()}`,
    });
  }
  // A failed CryptoUpdate changes nothing on chain, so it may be retried (inside the window again).
  retryIfFailed(st, "move");
  if (!st.steps["move"]) {
    requireMoveWindow(s, st.stakedPeriod);
    const q = currentPeriod(s.ctx);
    await recordRates(s, `move period ${q}`);
    const before = await readAccount(s, account, "before move");
    if (before.staked_node_id !== st.nodeA)
      throw new PreconditionError(`${account} is staked to ${before.staked_node_id}, not node A=${st.nodeA}`);
    lines.push(`before move: balance ${before.balance.balance}, pending_reward ${before.pending_reward}`);
  }
  const out = await submitStep(s, {
    key: "move",
    maxFeeTinybar: SMALL_MAX_FEE,
    memo: "restaker:v8:move",
    build: (f) => moveStake(f, account, st.nodeB),
    signers: () => keys(s),
  });
  if (out.kind === "dry-run") {
    lines.push(`[dry run] move: ${JSON.stringify(out.summary.update)} payer ${out.summary.payer}`);
    return report(s, "move", lines);
  }
  if (!succeeded(out.step) || !out.record) throw new PreconditionError(`move ended ${out.step.status}`);
  const D = consensusPeriod(out.record.consensus_timestamp);
  st.movePeriod = D;
  const after = await readAccount(s, account, "after move");
  s.save();
  lines.push(
    `move: ${out.step.txId} SUCCESS in period ${D} (${periodDate(D)}); paid ${rewardPaidTo(out.record, account)} tinybar for periods ${st.stakedPeriod + 1}…${D - 1}`,
    `after move: staked_node_id ${after.staked_node_id}, stake_period_start ${after.stake_period_start}`,
  );
  return report(s, "move", lines, {
    next: `trigger --execute at or after ${triggerEarliest(D).toISOString()}`,
  });
}

export async function v8Trigger(s: Session<V8State>): Promise<StageReport> {
  const st = s.state;
  if (!st.account || st.movePeriod === undefined || !succeeded(st.steps["move"])) {
    throw new PreconditionError("the move has not completed: run move --execute first");
  }
  const account = st.account;
  if (st.triggers.length >= V8_TRIGGERS) {
    return report(s, "trigger", [`all ${V8_TRIGGERS} triggers done`], { next: "evaluate" });
  }
  const n = st.triggers.length + 1;
  const key = `trigger-${n}`;
  retryIfFailed(st, key);
  const lines: string[] = [];
  if (!st.steps[key]) {
    const after = st.triggers.at(-1)?.period ?? st.movePeriod;
    if (currentPeriod(s.ctx) <= after) {
      throw new NotYetError(
        `${n > 1 ? `trigger-${n - 1} already ran today` : "the move ran today"}; ${key} is due the next day`,
        triggerEarliest(after),
      );
    }
    const q = await requireSnapshot(s);
    if (q !== st.movePeriod + n)
      lines.push(
        `NOTE ${key} runs in period ${q}, not D+${n}=${st.movePeriod + n}: rates for skipped days must come from observe`,
      );
    await recordRates(s, `${key} period ${q}`);
    const before = await readAccount(s, account, `before ${key}`);
    lines.push(`before ${key}: balance ${before.balance.balance}, pending_reward ${before.pending_reward}`);
  }
  const out = await submitStep(s, {
    key,
    maxFeeTinybar: SMALL_MAX_FEE,
    memo: `restaker:v8:${key}`,
    build: (f) => tinybarTransfer(f, s.ctx.funder.accountId, account, 1n),
    signers: () => keys(s),
  });
  if (out.kind === "dry-run") {
    lines.push(`[dry run] ${key}: transfers ${JSON.stringify(out.summary.transfers)}`);
    return report(s, "trigger", lines);
  }
  if (!succeeded(out.step) || !out.record)
    throw new PreconditionError(`${key} ended ${out.step.status}; re-run trigger to retry`);
  const period = consensusPeriod(out.record.consensus_timestamp);
  st.triggers.push({ key, period });
  s.save();
  lines.push(
    `${key}: ${out.step.txId} in period ${period}; staking reward ${rewardPaidTo(out.record, account)} tinybar`,
  );
  return report(s, "trigger", lines, {
    next:
      n < V8_TRIGGERS ? `trigger --execute at or after ${triggerEarliest(period).toISOString()}` : "evaluate",
  });
}

export async function v8Observe(s: Session<V8State>): Promise<StageReport> {
  const st = s.state;
  const q = currentPeriod(s.ctx);
  await recordRates(s, `observe period ${q}`);
  if (st.account) await readAccount(s, st.account, `observe period ${q}`);
  s.save();
  const rate = rateLookup(st);
  return report(s, "observe", [
    `period ${q - 1}: node A=${st.nodeA} rate ${rate(st.nodeA, q - 1) ?? "?"}, node B=${st.nodeB} rate ${rate(st.nodeB, q - 1) ?? "?"}`,
  ]);
}

function accountRead(st: V8State, label: string): Account | undefined {
  const r = lastRead(st, label);
  return r ? AccountSchema.parse(parseMirrorJson(r.text)) : undefined;
}

export async function v8Evaluate(s: Session<V8State>): Promise<StageReport> {
  const st = s.state;
  if (
    !st.account ||
    st.movePeriod === undefined ||
    st.stakedPeriod === undefined ||
    st.triggers.length < V8_TRIGGERS
  ) {
    throw new PreconditionError(
      `evaluate needs the move and ${V8_TRIGGERS} triggers (have ${st.triggers.length})`,
    );
  }
  const account = st.account;
  const D = st.movePeriod;
  const rate = rateLookup(st);
  const moveStep = st.steps["move"] as TxStep;
  const moveRecord = stepRecord(moveStep);
  const records: Record<string, unknown> = {
    move: moveStep.mirror ? parseMirrorJson(moveStep.mirror.text) : null,
  };

  const triggers = st.triggers.map((t) => {
    const step = st.steps[t.key];
    const record = step ? stepRecord(step) : undefined;
    if (!step || !record) throw new Error(`${t.key} has no mirror record in the state file`);
    if (step.mirror) records[t.key] = parseMirrorJson(step.mirror.text);
    const before = accountRead(st, `before ${t.key}`);
    if (!before) throw new Error(`no account read before ${t.key}`);
    return {
      key: t.key,
      txId: step.txId,
      period: t.period,
      totalStake: before.balance.balance,
      paid: rewardPaidTo(record, account),
    };
  });
  const prediction = predictV8({
    nodeA: st.nodeA,
    nodeB: st.nodeB,
    movePeriod: D,
    triggers: triggers.map((t) => ({ period: t.period, totalStake: t.totalStake })),
    rate,
  });
  const judgement = judgeV8(
    triggers.map((t) => t.paid),
    prediction,
  );

  const beforeMove = accountRead(st, "before move");
  const afterMove = accountRead(st, "after move");
  const movePaid = moveRecord ? rewardPaidTo(moveRecord, account) : 0n;
  const movePredicted = beforeMove
    ? engineReward(
        {
          currentPeriod: D,
          stakePeriodStart: st.stakedPeriod,
          totalStake: beforeMove.balance.balance,
          nodeId: st.nodeA,
        },
        rate,
      )
    : { amount: undefined, missing: [] };
  const wholeStakes = [beforeMove?.balance.balance, ...triggers.map((t) => t.totalStake)]
    .filter((b): b is bigint => b !== undefined)
    .map((b) => wholeHbar(b));
  const checks = {
    stakePeriodStartIsMoveDay: afterMove?.stake_period_start
      ? consensusPeriod(afterMove.stake_period_start) === D
      : undefined,
    movedToB: afterMove ? afterMove.staked_node_id === st.nodeB : undefined,
    wholeHbarConstant: new Set(wholeStakes.map(String)).size <= 1,
    movePayout: { observed: movePaid, predicted: movePredicted.amount, missingRates: movePredicted.missing },
    triggerPeriods: triggers.map((t, i) => ({ key: t.key, period: t.period, expected: D + i + 1 })),
  };

  const fmt = (r: { perTrigger: bigint[]; total: bigint }) => `[${r.perTrigger.join(", ")}] Σ ${r.total}`;
  const lines = [
    `observed staking_reward_transfers to ${account}: [${triggers.map((t) => t.paid).join(", ")}] Σ ${judgement.observedTotal}`,
    `code reading (day D=${D} pays nothing): ${fmt(prediction.code)}`,
    `old node pays day D: ${fmt(prediction.oldNodePaysSwitchDay)}`,
    `(diagnostic) new node pays day D: ${fmt(prediction.newNodePaysSwitchDay)}`,
    `move payout: observed ${movePaid}, engine ${movePredicted.amount ?? `? (missing ${movePredicted.missing.join(", ")})`}`,
  ];
  const recommendation =
    judgement.verdict === "code-reading"
      ? "keep forfeitDays = 1"
      : judgement.verdict === "old-node-pays-switch-day"
        ? "set the engine's forfeitDays to 0 and publish an algo message"
        : judgement.verdict === "inconclusive-missing-rates"
          ? "rates are missing (a trigger ran late): repeat V8 with triggers on D+1, D+2, D+3, or run observe daily"
          : judgement.verdict === "indistinguishable"
            ? "node A paid 0 on day D: repeat with a node A whose rate is above 0"
            : "neither reading: investigate before using either forfeitDays value";
  lines.push(
    `V8 ${judgement.verdict}${judgement.passed === undefined ? " (INCONCLUSIVE)" : judgement.passed ? " PASS" : " FAIL"}: ${recommendation}`,
  );
  const base = report(s, "evaluate", lines);
  return {
    ...base,
    ...(judgement.passed === undefined ? {} : { passed: judgement.passed }),
    evidence: {
      ...base.evidence,
      judgement,
      prediction,
      triggers,
      checks,
      recommendation,
      records,
      rates: st.rates,
    },
  };
}

export const V8_USAGE = `V8 on TESTNET: does the switch day pay on the old node?
usage: tsx apps/agent/src/verification/v8.ts <stage> [--state FILE] [--out FILE] [--execute]
stages:
  setup     [--node-a A (default 0)] [--node-b B (default 3)] [--hbar H (default 100)]  day s: create Z staked to A
  move      day D ≥ s+2, 11:00–13:00 UTC: move Z to node B
  trigger   once a day on D+1, D+2, D+3 after 00:05 UTC: 1-tinybar payout trigger
  evaluate  after the third trigger: compare Σ staking_reward_transfers with both readings (read-only)
  observe   store today's published rates (read-only; run daily if a trigger day is missed)
env: TESTNET_FUNDER_ID; with --execute also TESTNET_FUNDER_KEY (DER, testnet only)
without --execute: builds and prints the transactions, sends nothing and writes no state`;

export const V8_SPEC: TestSpec<V8State> = {
  test: "V8",
  usage: V8_USAGE,
  schema: V8StateSchema,
  init: initV8,
  options: { "node-a": { type: "string" }, "node-b": { type: "string" }, hbar: { type: "string" } },
  stages: {
    setup: { run: v8Setup, sends: true, creates: true },
    move: { run: v8Move, sends: true, creates: false },
    trigger: { run: v8Trigger, sends: true, creates: false },
    evaluate: { run: v8Evaluate, sends: false, creates: false },
    observe: { run: v8Observe, sends: false, creates: false },
  },
};
