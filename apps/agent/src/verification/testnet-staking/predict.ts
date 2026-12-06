/**
 * Engine predictions for the testnet payouts, from @restaker/core's accountReward (the port of
 * StakingRewardsApi.computeRewardFromDetails) and node rates published on the testnet mirror.
 *
 * V8 compares two readings of a stake move on day D (build plan Section 2.1 vs HIP-406 case 4):
 *  - code: the move sets stakePeriodStart = D, so day D pays on neither node. Triggers on D+1, D+2, D+3
 *    pay 0, stake × rate_B(D+1), stake × rate_B(D+2).
 *  - old node pays the switch day: as above plus stake × rate_A(D), paid at the first trigger.
 * A third, diagnostic reading (the new node pays day D) is computed too, so an unexpected result can be
 * named rather than only called "neither".
 */
import { accountReward, type Period, type RatePerHbar, type Tinybar } from "@restaker/core";

export type RateLookup = (nodeId: number, period: Period) => RatePerHbar | undefined;

/** accountReward with a rate lookup that may lack periods: the amount, or the missing "node:period"s. */
export function engineReward(
  input: { currentPeriod: Period; stakePeriodStart: Period; totalStake: Tinybar; nodeId: number },
  rate: RateLookup,
): { amount: Tinybar | undefined; missing: string[] } {
  const missing: string[] = [];
  const amount = accountReward({
    currentPeriod: input.currentPeriod,
    stakePeriodStart: input.stakePeriodStart,
    totalStake: input.totalStake,
    rateFor: (p) => {
      const r = rate(input.nodeId, p);
      if (r === undefined) {
        missing.push(`${input.nodeId}:${p}`);
        return 0n;
      }
      return r;
    },
  });
  return { amount: missing.length ? undefined : amount, missing };
}

export interface V8Trigger {
  /** Period whose consensus time the trigger landed in. */
  period: Period;
  /** Account balance just before the trigger, tinybar. */
  totalStake: Tinybar;
}

export interface V8PredictionInput {
  nodeA: number;
  nodeB: number;
  /** D: the period the move reached consensus in. */
  movePeriod: Period;
  triggers: readonly V8Trigger[];
  rate: RateLookup;
}

export interface V8Reading {
  perTrigger: Tinybar[];
  total: Tinybar;
  /** "node:period" rates the prediction needed but the state does not have. */
  missing: string[];
}

export interface V8Prediction {
  code: V8Reading;
  oldNodePaysSwitchDay: V8Reading;
  newNodePaysSwitchDay: V8Reading;
}

function withSwitchDay(
  code: V8Reading,
  extra: { amount: Tinybar | undefined; missing: string[] },
): V8Reading {
  const perTrigger = [...code.perTrigger];
  perTrigger[0] = (perTrigger[0] ?? 0n) + (extra.amount ?? 0n);
  return {
    perTrigger,
    total: perTrigger.reduce((s, a) => s + a, 0n),
    missing: [...new Set([...code.missing, ...extra.missing])],
  };
}

export function predictV8(input: V8PredictionInput): V8Prediction {
  const D = input.movePeriod;
  const [first] = input.triggers;
  if (!first) throw new Error("V8 needs at least one trigger");
  let prev = D;
  for (const t of input.triggers) {
    if (t.period <= prev)
      throw new Error(`triggers must fall in increasing periods after D=${D}: got ${t.period}`);
    prev = t.period;
  }

  // Code reading: stakePeriodStart = D after the move, then q − 1 after each payout in period q.
  let start = D;
  const perTrigger: Tinybar[] = [];
  const missing: string[] = [];
  for (const t of input.triggers) {
    const r = engineReward(
      { currentPeriod: t.period, stakePeriodStart: start, totalStake: t.totalStake, nodeId: input.nodeB },
      input.rate,
    );
    perTrigger.push(r.amount ?? 0n);
    missing.push(...r.missing);
    start = Math.max(start, t.period - 1);
  }
  const code: V8Reading = { perTrigger, total: perTrigger.reduce((s, a) => s + a, 0n), missing };

  // Day D alone (stakePeriodStart D − 1, paid in D + 1) on a given node, at the first trigger's stake.
  const switchDay = (nodeId: number) =>
    engineReward(
      { currentPeriod: D + 1, stakePeriodStart: D - 1, totalStake: first.totalStake, nodeId },
      input.rate,
    );
  return {
    code,
    oldNodePaysSwitchDay: withSwitchDay(code, switchDay(input.nodeA)),
    newNodePaysSwitchDay: withSwitchDay(code, switchDay(input.nodeB)),
  };
}

export type V8Verdict =
  | "code-reading"
  | "old-node-pays-switch-day"
  | "new-node-pays-switch-day"
  | "neither"
  | "indistinguishable"
  | "inconclusive-missing-rates";

export interface V8Judgement {
  verdict: V8Verdict;
  /** The pass rule "day D earns nothing on either node"; undefined when the data cannot decide. */
  passed: boolean | undefined;
  observedTotal: Tinybar;
  perTriggerMatches: { code: boolean; oldNodePaysSwitchDay: boolean; newNodePaysSwitchDay: boolean };
}

export function judgeV8(observed: readonly Tinybar[], p: V8Prediction): V8Judgement {
  const observedTotal = observed.reduce((s, a) => s + a, 0n);
  const same = (r: V8Reading) =>
    r.perTrigger.length === observed.length && r.perTrigger.every((a, i) => a === observed[i]);
  const perTriggerMatches = {
    code: same(p.code),
    oldNodePaysSwitchDay: same(p.oldNodePaysSwitchDay),
    newNodePaysSwitchDay: same(p.newNodePaysSwitchDay),
  };
  const base = { observedTotal, perTriggerMatches };
  const missing = [...p.code.missing, ...p.oldNodePaysSwitchDay.missing, ...p.newNodePaysSwitchDay.missing];
  if (missing.length) return { verdict: "inconclusive-missing-rates", passed: undefined, ...base };
  if (p.code.total === p.oldNodePaysSwitchDay.total)
    return { verdict: "indistinguishable", passed: undefined, ...base };
  if (observedTotal === p.code.total) return { verdict: "code-reading", passed: true, ...base };
  if (observedTotal === p.oldNodePaysSwitchDay.total)
    return { verdict: "old-node-pays-switch-day", passed: false, ...base };
  if (observedTotal === p.newNodePaysSwitchDay.total)
    return { verdict: "new-node-pays-switch-day", passed: false, ...base };
  return { verdict: "neither", passed: false, ...base };
}
