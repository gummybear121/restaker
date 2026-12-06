import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type {
  AllocatorParams,
  NodeState,
  RatePerHbar,
  Snapshot,
  StakingConfig,
  Tinybar,
} from "@restaker/core";
import { DEFAULT_STAKING_CONFIG, formatHbar, nodeRate, WF_V1_PARAMS, wholeHbar } from "@restaker/core";
import type { Db, ShadowProposalRow } from "@restaker/db";
import { shadowProposals } from "@restaker/db";
import type { FileArchive } from "../archive/file-archive.ts";
import { loadArchivedSnapshot } from "./report.ts";

/**
 * Shadow-mode check (build plan Phase 2, test plan: "For each proposal, compare the predicted target
 * rate with the target's actual reward_rate_start in the next snapshot. Count buffer breaches"; exit
 * criterion 2). It runs daily on mainnet, where no proposal is executed, so it scores what *would*
 * have happened had every proposal been accepted.
 *
 * Timing (core snapshot.ts): a move made in period pd forfeits pd and earns the target from pd + 1.
 * - Snapshot pd + 1 holds every node's stake_rewarded at the start of pd + 1: whether the target stayed
 *   under its buffer is known the morning after (the buffer-breach check).
 * - The rate the target pays for pd + 1 is reward_rate_start in snapshot pd + 2. Until pd + 2 is archived
 *   the realised rate is provisional: nodeRate(R of pd, stake at the start of pd + 1).
 *
 * Scenario. In "shadow" mode every proposal that is not `executed` is overlaid on the real stake of
 * pd + 1 (its stake leaves the source and joins the target), like the back-test (core backtest.ts);
 * executed ones are already in the mirror's numbers. In "actual" mode nothing is overlaid: only
 * executed proposals count as moved, the rest are scored as the move the client did not make.
 * Where no overlay touches a node and snapshot pd + 2 is archived, the published reward_rate_start is
 * used as is; elsewhere the rate is recomputed with core nodeRate (golden-tested against the protocol).
 *
 * Buffer breach (Section 3.3 steps 2 and 3, test plan "No target ends above max_stake × (1 − β)",
 * risk T5): the target's scenario stake at the start of pd + 1 is above max_stake × (1 − β), the room
 * the allocator promised to leave. Graded by severity:
 * - "buffer":   above max_stake × (1 − β), still ≤ max_stake: the rate is still R, the margin is gone;
 * - "over-cap": above max_stake: the target pays less than R (the real loss);
 * - "removed":  the target node is not in snapshot pd + 1 at all.
 *
 * The pure comparison (checkShadowPeriod, rollUpShadow) would sit well in packages/core next to
 * backtest.ts; it lives here because core's index is shared with parallel work.
 */

export type ShadowMode = "shadow" | "actual";
export type ShadowOutcome = "ok" | "buffer" | "over-cap" | "removed";
/** published: snapshot pd + 2's reward_rate_start; simulated: nodeRate with R of pd + 1 over the
 * scenario stake; provisional: nodeRate with R of pd (pd + 2 not archived yet); removed: not live. */
export type RateSource = "published" | "simulated" | "provisional" | "removed";

export type ShadowProposal = Pick<
  ShadowProposalRow,
  | "id"
  | "pd"
  | "accountId"
  | "fromNode"
  | "toNode"
  | "stake"
  | "rFrom"
  | "rTo"
  | "gainDay"
  | "forfeit"
  | "state"
>;

export interface ProposalCheck {
  id: string;
  accountId: string;
  state: ShadowProposal["state"];
  fromNode: number | null;
  toNode: number;
  stakeHbar: bigint;
  /** The move counts as made in the scenario (shadow mode: always; actual mode: executed only). */
  moved: boolean;
  outcome: ShadowOutcome;
  /** Target's scenario stake_rewarded at the start of pd + 1 (with this move), tinybar. */
  targetStake: Tinybar | undefined;
  targetMaxStake: Tinybar | undefined;
  /** targetStake / max_stake in basis points. */
  targetFillBps: bigint | undefined;
  predictedToRate: RatePerHbar;
  realisedToRate: RatePerHbar;
  toRateSource: RateSource;
  /** predicted − realised: positive means the proposal over-promised. */
  toRateError: bigint;
  /** Snapshot pd + 2's reward_rate_start for the target, as published (no overlay), when archived. */
  publishedToRate: RatePerHbar | undefined;
  predictedFromRate: RatePerHbar;
  /** What the client would have earned on pd + 1 by staying put (with every other move made). */
  realisedFromRate: RatePerHbar;
  fromRateSource: RateSource;
  fromRateError: bigint;
  predictedGainDay: Tinybar;
  /** whole HBAR × (realisedToRate − realisedFromRate): the first earning day's uplift. */
  realisedGainDay: Tinybar;
  predictedForfeit: Tinybar;
  /** whole HBAR × the rate the source paid for pd (snapshot pd + 1's reward_rate_start). */
  realisedForfeit: Tinybar;
}

export interface ShadowTotals {
  proposals: number;
  /** Proposals whose outcome is not "ok". */
  breaches: number;
  /** breaches / proposals in percent, two decimals ("0.00" when there are no proposals). */
  breachRatePct: string;
  byOutcome: Record<ShadowOutcome, number>;
  /** realised target rate === predicted, as integers. */
  exactMatches: number;
  /**
   * Exit criterion 2 ("100% integer match between predicted and actual target rates, for every target
   * that stayed below its cap"): `eligible` = targets that stayed ≤ max_stake; `matched` = those where
   * both sides are exactly the network rate of their own period (predicted = R of pd − 1 the allocator
   * used, realised = R of pd + 1), so any difference is R's own drift, not crowding.
   */
  criterion2: { eligible: number; matched: number };
  /** Mean of predicted − realised target rate, tinybar per HBAR per day, two decimals. */
  meanToRateError: string;
  /** Largest |predicted − realised| target rate. */
  maxAbsToRateError: bigint;
  predictedGainDay: Tinybar;
  realisedGainDay: Tinybar;
  predictedForfeit: Tinybar;
  realisedForfeit: Tinybar;
}

export interface ShadowDayReport extends ShadowTotals {
  period: number;
  mode: ShadowMode;
  bufferBps: bigint;
  /** R the allocator used (snapshot pd's previousRate), when snapshot pd is archived. */
  predictionRate: RatePerHbar | undefined;
  /** R of pd + 1 (snapshot pd + 2) when final, else R of pd (snapshot pd + 1). */
  realisedRate: RatePerHbar;
  /** Snapshot pd + 2 is archived: realised rates are final. */
  final: boolean;
  checks: ProposalCheck[];
}

export interface ShadowRangeReport extends ShadowTotals {
  kind: "restaker.shadow-check";
  from: number;
  to: number;
  mode: ShadowMode;
  /** Periods scored (snapshot pd + 1 archived), with or without proposals. */
  daysChecked: number;
  /** Periods whose realised rates are final (snapshot pd + 2 archived). */
  daysFinal: number;
  /** Longest run of consecutive scored periods (the plan asks for ≥ 14). */
  longestRun: number;
  missing: { period: number; reason: string }[];
  days: ShadowDayReport[];
}

export interface ShadowPeriodInput {
  period: number;
  proposals: readonly ShadowProposal[];
  /** Snapshot pd: only its previousRate (the R the allocator used) is read. */
  prediction?: Pick<Snapshot, "period" | "previousRate"> | undefined;
  next: Pick<Snapshot, "period" | "previousRate" | "nodes">;
  after?: Pick<Snapshot, "period" | "previousRate" | "nodes"> | undefined;
  mode?: ShadowMode;
  params?: AllocatorParams;
  config?: StakingConfig;
}

const OUTCOMES: readonly ShadowOutcome[] = ["ok", "buffer", "over-cap", "removed"];
const abs = (x: bigint) => (x < 0n ? -x : x);

/** n / d with two decimals, rounded half away from zero. */
function fixed2(n: bigint, d: bigint): string {
  if (d === 0n) return "0.00";
  const q = (abs(n) * 100n * 2n + abs(d)) / (abs(d) * 2n);
  const neg = n < 0n !== d < 0n && q !== 0n;
  const s = q.toString().padStart(3, "0");
  return `${neg ? "-" : ""}${s.slice(0, -2)}.${s.slice(-2)}`;
}

function outcomeOf(node: NodeState | undefined, stake: Tinybar, bufferBps: bigint): ShadowOutcome {
  if (!node) return "removed";
  if (stake > node.maxStake) return "over-cap";
  // Same integer rule as core nodeRoom: usable = max_stake × (1 − β), rounded down
  if (stake > (node.maxStake * (10_000n - bufferBps)) / 10_000n) return "buffer";
  return "ok";
}

/** Scores one period's proposals against the next snapshot(s). Pure and deterministic. */
export function checkShadowPeriod(input: ShadowPeriodInput): ShadowDayReport {
  const { period, next, after } = input;
  const mode = input.mode ?? "shadow";
  const params = input.params ?? WF_V1_PARAMS;
  const config = input.config ?? DEFAULT_STAKING_CONFIG;
  if (next.period !== period + 1)
    throw new RangeError(`next snapshot is ${next.period}, expected ${period + 1}`);
  if (after && after.period !== period + 2) {
    throw new RangeError(`after snapshot is ${after.period}, expected ${period + 2}`);
  }
  const R = after?.previousRate ?? next.previousRate;
  const nextNodes = new Map(next.nodes.map((n) => [n.nodeId, n]));
  const afterNodes = new Map((after?.nodes ?? []).map((n) => [n.nodeId, n]));

  const own = input.proposals.filter((p) => p.pd === period);
  const overlaid = (p: ShadowProposal) => mode === "shadow" && p.state !== "executed";
  const moved = (p: ShadowProposal) => mode === "shadow" || p.state === "executed";
  const delta = new Map<number, bigint>();
  const shift = (node: number | null, by: bigint) => {
    if (node !== null) delta.set(node, (delta.get(node) ?? 0n) + by);
  };
  for (const p of own) {
    if (!overlaid(p)) continue;
    shift(p.toNode, p.stake);
    shift(p.fromNode, -p.stake);
  }

  /** Stake at the start of pd + 1 in the scenario, plus `extra` for this client, and the rate on it. */
  const rateAt = (nodeId: number | null, extra: bigint) => {
    const n = nodeId === null ? undefined : nextNodes.get(nodeId);
    if (!n || nodeId === null)
      return { node: n, stake: undefined, rate: 0n, source: "removed" as RateSource };
    const shiftBy = (delta.get(nodeId) ?? 0n) + extra;
    const raw = n.stakeRewarded + shiftBy;
    const stake = raw > 0n ? raw : 0n;
    const published = afterNodes.get(nodeId)?.rewardRateStart;
    if (shiftBy === 0n && published !== undefined) {
      return { node: n, stake, rate: published, source: "published" as RateSource };
    }
    const rate = nodeRate({ networkRate: R, stakeRewardStart: stake, maxStake: n.maxStake }, config);
    return { node: n, stake, rate, source: (after ? "simulated" : "provisional") as RateSource };
  };

  const checks: ProposalCheck[] = own.map((p) => {
    const isMoved = moved(p);
    const hbar = wholeHbar(p.stake);
    const to = rateAt(p.toNode, isMoved ? 0n : p.stake);
    const from = rateAt(p.fromNode, isMoved ? p.stake : 0n);
    const forfeitRate = p.fromNode === null ? 0n : (nextNodes.get(p.fromNode)?.rewardRateStart ?? 0n);
    const outcome = outcomeOf(to.node, to.stake ?? 0n, params.bufferBps);
    return {
      id: p.id,
      accountId: p.accountId,
      state: p.state,
      fromNode: p.fromNode,
      toNode: p.toNode,
      stakeHbar: hbar,
      moved: isMoved,
      outcome,
      targetStake: to.stake,
      targetMaxStake: to.node?.maxStake,
      targetFillBps:
        to.node && to.stake !== undefined && to.node.maxStake > 0n
          ? (to.stake * 10_000n) / to.node.maxStake
          : undefined,
      predictedToRate: p.rTo,
      realisedToRate: to.rate,
      toRateSource: to.source,
      toRateError: p.rTo - to.rate,
      publishedToRate: afterNodes.get(p.toNode)?.rewardRateStart,
      predictedFromRate: p.rFrom,
      realisedFromRate: from.rate,
      fromRateSource: from.source,
      fromRateError: p.rFrom - from.rate,
      predictedGainDay: p.gainDay,
      realisedGainDay: hbar * (to.rate - from.rate),
      predictedForfeit: p.forfeit,
      realisedForfeit: hbar * forfeitRate,
    };
  });

  const predictionRate = input.prediction?.previousRate;
  return {
    period,
    mode,
    bufferBps: params.bufferBps,
    predictionRate,
    realisedRate: R,
    final: after !== undefined,
    ...totals(checks, (c) => atNetworkRate(c, predictionRate, R)),
    checks,
  };
}

/** Both sides of the target rate are exactly their period's R (criterion 2's integer match). */
function atNetworkRate(
  c: ProposalCheck,
  predictionRate: RatePerHbar | undefined,
  realisedRate: RatePerHbar,
): boolean {
  return (
    predictionRate !== undefined && c.predictedToRate === predictionRate && c.realisedToRate === realisedRate
  );
}

function totals(checks: readonly ProposalCheck[], atR: (c: ProposalCheck) => boolean): ShadowTotals {
  const byOutcome = Object.fromEntries(OUTCOMES.map((o) => [o, 0])) as Record<ShadowOutcome, number>;
  let errorSum = 0n;
  let maxAbs = 0n;
  let exact = 0;
  let eligible = 0;
  let matched = 0;
  const sums = { predictedGainDay: 0n, realisedGainDay: 0n, predictedForfeit: 0n, realisedForfeit: 0n };
  for (const c of checks) {
    byOutcome[c.outcome] += 1;
    errorSum += c.toRateError;
    if (abs(c.toRateError) > maxAbs) maxAbs = abs(c.toRateError);
    if (c.toRateError === 0n) exact += 1;
    if (c.outcome === "ok" || c.outcome === "buffer") {
      eligible += 1;
      if (atR(c)) matched += 1;
    }
    sums.predictedGainDay += c.predictedGainDay;
    sums.realisedGainDay += c.realisedGainDay;
    sums.predictedForfeit += c.predictedForfeit;
    sums.realisedForfeit += c.realisedForfeit;
  }
  const breaches = checks.length - byOutcome.ok;
  return {
    proposals: checks.length,
    breaches,
    breachRatePct: fixed2(BigInt(breaches) * 100n, BigInt(checks.length)),
    byOutcome,
    exactMatches: exact,
    criterion2: { eligible, matched },
    meanToRateError: fixed2(errorSum, BigInt(checks.length)),
    maxAbsToRateError: maxAbs,
    ...sums,
  };
}

/** Totals over several scored days (the ≥ 14-day rollup). */
export function rollUpShadow(
  from: number,
  to: number,
  mode: ShadowMode,
  days: readonly ShadowDayReport[],
  missing: readonly { period: number; reason: string }[],
): ShadowRangeReport {
  const sorted = [...days].sort((a, b) => a.period - b.period);
  const dayOf = new Map(sorted.flatMap((d) => d.checks.map((c) => [c, d] as const)));
  const t = totals([...dayOf.keys()], (c) => {
    const d = dayOf.get(c);
    return d !== undefined && atNetworkRate(c, d.predictionRate, d.realisedRate);
  });
  let longestRun = 0;
  let run = 0;
  let prev: number | undefined;
  for (const d of sorted) {
    run = prev !== undefined && d.period === prev + 1 ? run + 1 : 1;
    prev = d.period;
    if (run > longestRun) longestRun = run;
  }
  return {
    kind: "restaker.shadow-check",
    from,
    to,
    mode,
    daysChecked: sorted.length,
    daysFinal: sorted.filter((d) => d.final).length,
    longestRun,
    missing: [...missing],
    ...t,
    days: sorted,
  };
}

/** Archived snapshots by period. */
export interface SnapshotSource {
  /** Archived periods, ascending. */
  periods(): number[];
  load(period: number): Snapshot | undefined;
}

export function archiveSnapshots(archive: FileArchive): SnapshotSource {
  return {
    periods: () => archive.periods(),
    load: (p) => {
      if (!archive.has(p)) return undefined;
      const s = loadArchivedSnapshot(archive, p);
      if (s.period !== p) throw new Error(`archived pd-${p} holds the snapshot of period ${s.period}`);
      return s;
    },
  };
}

/** Proposals of periods from..to, any state. */
export type ShadowProposalSource = (from: number, to: number) => Promise<ShadowProposal[]>;

export function dbShadowProposals(db: Db): ShadowProposalSource {
  return (from, to) => shadowProposals(db, from, to);
}

export interface ShadowCheckDeps {
  snapshots: SnapshotSource;
  proposals: ShadowProposalSource;
}

export interface ShadowCheckOptions {
  /** One period. Defaults to the newest period whose next snapshot is archived. */
  period?: number;
  /** A range of periods (both inclusive); overrides `period`. */
  from?: number;
  to?: number;
  mode?: ShadowMode;
  params?: AllocatorParams;
  /** Also write the JSON report here. */
  out?: string;
}

export class ShadowCheckError extends Error {
  override name = "ShadowCheckError";
}

/** The `shadow-check` job: scores one period or a range and returns the rollup. */
export async function runShadowCheck(
  deps: ShadowCheckDeps,
  opts: ShadowCheckOptions = {},
): Promise<ShadowRangeReport> {
  let from = opts.from;
  let to = opts.to;
  if (from === undefined || to === undefined) {
    if (from !== undefined || to !== undefined)
      throw new ShadowCheckError("give both from and to, or neither");
    const latest = deps.snapshots.periods().at(-1);
    const period = opts.period ?? (latest === undefined ? undefined : latest - 1);
    if (period === undefined) throw new ShadowCheckError("the archive is empty");
    from = period;
    to = period;
  }
  if (!Number.isInteger(from) || !Number.isInteger(to) || from > to) {
    throw new ShadowCheckError(`bad period range ${from}..${to}`);
  }
  const mode = opts.mode ?? "shadow";
  const rows = await deps.proposals(from, to);
  const cache = new Map<number, Snapshot | undefined>();
  const load = (p: number) => {
    if (!cache.has(p)) cache.set(p, deps.snapshots.load(p));
    return cache.get(p);
  };
  const days: ShadowDayReport[] = [];
  const missing: { period: number; reason: string }[] = [];
  for (let p = from; p <= to; p++) {
    const next = load(p + 1);
    if (!next) {
      missing.push({ period: p, reason: `snapshot ${p + 1} is not archived` });
      continue;
    }
    days.push(
      checkShadowPeriod({
        period: p,
        proposals: rows.filter((r) => r.pd === p),
        prediction: load(p),
        next,
        after: load(p + 2),
        mode,
        ...(opts.params ? { params: opts.params } : {}),
      }),
    );
  }
  const report = rollUpShadow(from, to, mode, days, missing);
  if (opts.out !== undefined) writeShadowReport(opts.out, report);
  return report;
}

/** JSON with bigints as decimal strings. */
export function shadowReportJson(report: ShadowRangeReport): string {
  return JSON.stringify(report, (_k, v: unknown) => (typeof v === "bigint" ? v.toString() : v), 2);
}

export function writeShadowReport(path: string, report: ShadowRangeReport): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${shadowReportJson(report)}\n`);
}

const pctBps = (bps: bigint) => fixed2(bps, 100n);

/** A short human summary: totals, one line per day, then every breach. */
export function formatShadowReport(r: ShadowRangeReport): string {
  const range = r.from === r.to ? `period ${r.from}` : `periods ${r.from}..${r.to}`;
  const lines = [
    `shadow-check ${range} (${r.mode}): ${r.daysChecked} day(s) scored, ${r.daysFinal} final, longest run ${r.longestRun}`,
    `proposals ${r.proposals}, buffer breaches ${r.breaches} (${r.breachRatePct}%): ` +
      `buffer ${r.byOutcome.buffer}, over-cap ${r.byOutcome["over-cap"]}, removed ${r.byOutcome.removed}`,
    `target rate error (predicted − realised, tinybar/HBAR/day): mean ${r.meanToRateError}, max |${r.maxAbsToRateError}|; ` +
      `exact ${r.exactMatches}/${r.proposals}; criterion 2 ${r.criterion2.matched}/${r.criterion2.eligible}`,
    `first-day gain: predicted ${formatHbar(r.predictedGainDay)} HBAR, realised ${formatHbar(r.realisedGainDay)} HBAR; ` +
      `forfeit predicted ${formatHbar(r.predictedForfeit)}, realised ${formatHbar(r.realisedForfeit)} HBAR`,
  ];
  for (const m of r.missing) lines.push(`  ${m.period}: not scored, ${m.reason}`);
  for (const d of r.days) {
    lines.push(
      `  ${d.period}: ${d.proposals} proposal(s), ${d.breaches} breach(es), R ${d.predictionRate ?? "?"} → ${d.realisedRate}` +
        `${d.final ? "" : " (provisional)"}, mean error ${d.meanToRateError}`,
    );
    for (const c of d.checks) {
      if (c.outcome === "ok") continue;
      const fill = c.targetFillBps === undefined ? "gone" : `fill ${pctBps(c.targetFillBps)}%`;
      lines.push(
        `    ${c.outcome}: ${c.id} ${c.fromNode ?? "-"} → ${c.toNode} (${c.stakeHbar} HBAR), ${fill}, ` +
          `rate ${c.predictedToRate} predicted, ${c.realisedToRate} realised`,
      );
    }
  }
  return lines.join("\n");
}
