import { z } from "zod";
import type { Proposal, SkipReason } from "./allocator.ts";
import { WF_V1_ALGO_VERSION } from "./allocator.ts";
import type { CheckResult, Segment } from "./checker.ts";
import { STALE_DAYS } from "./checker.ts";
import type { AllocatorParams, MoveVerdict } from "./move-economics.ts";
import { WF_V1_PARAMS } from "./move-economics.ts";
import type { RatePerHbar, Tinybar } from "./units.ts";
import { periodDate, TINYBARS_PER_HBAR } from "./units.ts";

/**
 * Plain-language explanations (build plan Section 3.5). Every number is computed and formatted here
 * by deterministic code; an LLM may only reword the facts. Its output is validated with zod and by
 * `explanationProblems`, never feeds transaction parameters, and falls back to `templateExplanation`.
 */

/** Rewards older than this many periods are dropped when finally paid (StakingRewardsApi). */
const FORFEIT_AFTER_DAYS = 365;

/** Shown with every explanation by the UI; never written by the LLM. */
export const NOT_ADVICE = "This is general information, not investment advice.";

function groupThousands(n: bigint): string {
  return n.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

/** Whole HBAR, truncated toward zero, with thousands separators: 1_948_712_696_310n → "19,487". */
export function displayWholeHbar(amount: Tinybar): string {
  const abs = amount < 0n ? -amount : amount;
  const whole = abs / TINYBARS_PER_HBAR;
  return `${amount < 0n && whole > 0n ? "-" : ""}${groupThousands(whole)}`;
}

/** Basis points as a percentage with two decimals: 200n → "2.00%". */
export function displayBps(bps: bigint): string {
  const abs = bps < 0n ? -bps : bps;
  return `${bps < 0n ? "-" : ""}${abs / 100n}.${(abs % 100n).toString().padStart(2, "0")}%`;
}

/** A daily rate in tinybar per HBAR as an APR, rounded down: 4967n → "1.81%". */
export function displayApr(rate: RatePerHbar): string {
  return displayBps((rate * 365n * 10_000n) / TINYBARS_PER_HBAR);
}

/** The proposed move, when the allocator made one. */
export interface MoveFacts {
  fromNodeId: number;
  fromNodeRemoved: boolean;
  toNodeId: number;
  /** From the check's target list; null when the check is absent or does not list the node. */
  toNodeAccountId: string | null;
  stakeHbar: string;
  oldApr: string;
  newApr: string;
  dailyGainHbar: string;
  yearlyGainHbar: string;
  forfeitHbar: string;
  breakevenDays: string | null;
}

/**
 * The only context an explanation may use. Built from engine output alone; every amount is a display
 * string (whole HBAR, APR rounded down to 2 decimals, days), so the object is JSON-safe and an LLM
 * has nothing to compute.
 */
export interface DecisionFacts {
  algoVersion: string;
  snapshotHash: string;
  /** UTC date of the staking period (YYYY-MM-DD). */
  date: string;
  accountId: string;
  /** Null when only a proposal was given. */
  segment: Segment | null;
  verdict: MoveVerdict;
  /** "proposed", the allocator's skip reason, or null when the allocator was not run. */
  outcome: "proposed" | SkipReason | null;
  stakeHbar: string;
  networkApr: string | null;
  currentApr: string | null;
  currentNodeId: number | null;
  currentNodeAccountId: string | null;
  lossPerDayHbar: string | null;
  lossPerYearHbar: string | null;
  switchCostHbar: string | null;
  breakevenDays: string | null;
  unpaidDays: string | null;
  pendingRewardPhantom: boolean;
  /** Nodes with room for the whole stake under the buffer. */
  eligibleTargets: string | null;
  move: MoveFacts | null;
  /** Set when `move` is the free checker's pick for display, not a stored allocator proposal. */
  checkerPick?: true;
  rules: {
    staleAfterDays: string;
    forfeitAfterDays: string;
    horizonDays: string;
    minGainMultiple: string;
    /** δ as a share of the full rate. */
    hysteresis: string;
    forfeitDays: string;
  };
}

export interface DecisionFactsInput {
  check?: CheckResult;
  proposal?: Proposal;
  /** The allocator's skip reason for this account, when it was skipped. */
  skipReason?: SkipReason;
  /** Required unless a proposal (which records it) is given. */
  snapshotHash?: string;
  /** Parameters the check and allocator ran with. */
  params?: AllocatorParams;
  /** The proposal is the checker's pick shown to a visitor, not one the allocator stored. */
  checkerPick?: boolean;
}

const days = (d: bigint | number | undefined): string | null =>
  d === undefined ? null : groupThousands(BigInt(d));

export function buildDecisionFacts(input: DecisionFactsInput): DecisionFacts {
  const { check, proposal, skipReason } = input;
  const params = input.params ?? WF_V1_PARAMS;
  if (!check && !proposal) throw new Error("decision facts need a check result or a proposal");
  if (check && proposal && check.accountId !== proposal.accountId)
    throw new Error(`check is for ${check.accountId}, proposal is for ${proposal.accountId}`);
  if (proposal && skipReason !== undefined) throw new Error("an account is either proposed or skipped");
  if (proposal && input.snapshotHash !== undefined && input.snapshotHash !== proposal.snapshotHash)
    throw new Error("snapshot hash differs from the proposal's");
  if (check && proposal && check.period !== proposal.period)
    throw new Error("check and proposal are for different periods");
  const snapshotHash = proposal?.snapshotHash ?? input.snapshotHash;
  if (snapshotHash === undefined) throw new Error("snapshot hash is required");
  const accountId = check?.accountId ?? proposal?.accountId ?? "";
  const period = check?.period ?? proposal?.period ?? 0;

  let move: MoveFacts | null = null;
  if (proposal) {
    const toNodeAccountId = check?.targets.find((t) => t.nodeId === proposal.toNode)?.accountId ?? null;
    move = {
      fromNodeId: proposal.fromNode,
      fromNodeRemoved: proposal.fromRemoved,
      toNodeId: proposal.toNode,
      toNodeAccountId,
      stakeHbar: displayWholeHbar(proposal.stake),
      oldApr: displayApr(proposal.rateOld),
      newApr: displayApr(proposal.rateNew),
      dailyGainHbar: displayWholeHbar(proposal.projectedDailyGain),
      yearlyGainHbar: displayWholeHbar(proposal.projectedDailyGain * 365n),
      forfeitHbar: displayWholeHbar(proposal.forfeit),
      breakevenDays: days(proposal.breakevenDays),
    };
  }

  return {
    algoVersion: proposal?.algoVersion ?? WF_V1_ALGO_VERSION,
    snapshotHash,
    date: periodDate(period),
    accountId,
    segment: check?.segment ?? null,
    verdict: proposal ? "move" : (check?.verdict ?? "no-gain"),
    outcome: proposal ? "proposed" : (skipReason ?? null),
    stakeHbar: check ? groupThousands(check.stakeHbar) : displayWholeHbar(proposal?.stake ?? 0n),
    networkApr: check ? displayApr(check.networkRate) : null,
    currentApr: check ? displayApr(check.currentRate) : (move?.oldApr ?? null),
    currentNodeId: check ? check.stakedNodeId : (proposal?.fromNode ?? null),
    currentNodeAccountId: check?.nodeAccountId ?? null,
    lossPerDayHbar: check ? displayWholeHbar(check.lossPerDay) : null,
    lossPerYearHbar: check ? displayWholeHbar(check.lossPerYear) : null,
    switchCostHbar: check ? displayWholeHbar(check.switchCost) : null,
    breakevenDays: check ? days(check.breakevenDays) : null,
    unpaidDays: days(check?.unpaidDays),
    pendingRewardPhantom: check?.pendingRewardPhantom ?? false,
    eligibleTargets: check ? String(check.targets.length) : null,
    move,
    ...(input.checkerPick && move ? { checkerPick: true as const } : {}),
    rules: {
      staleAfterDays: String(STALE_DAYS),
      forfeitAfterDays: String(FORFEIT_AFTER_DAYS),
      horizonDays: params.horizonDays.toString(),
      minGainMultiple: params.minGainMultiple.toString(),
      hysteresis: displayBps(params.hysteresisBps),
      forfeitDays: params.forfeitDays.toString(),
    },
  };
}

/**
 * The JSON an LLM must return (build plan Phase 3 task F.2). Strict: extra keys are rejected.
 * `numbersUsed` lists every number written in summary and steps, as written there.
 */
export const ExplanationSchema = z.strictObject({
  summary: z.string().min(1).max(280),
  steps: z.array(z.string().min(1).max(160)).min(1).max(4),
  numbersUsed: z.array(z.string().min(1).max(40)).max(40),
});
export type Explanation = z.infer<typeof ExplanationSchema>;

const ADVICE: readonly RegExp[] = [
  /\byou(?:'d| would)? (?:should|must|need to|ought to|have to)\b/i,
  /\b(?:we|i) (?:recommend|suggest|advise|urge)\b/i,
  /\brecommend/i,
  /\bguarantee/i,
  /\brisk[- ]?free\b/i,
  /\b(?:no|zero|without) risk\b/i,
  /\bsafe bet\b/i,
  /\bwill (?:earn|make|get|receive|gain|grow|pay|profit|double)\b/i,
  /\b(?:can't|cannot|can not) lose\b/i,
  /\b(?:certain(?:ly)?|definitely|assured)\b/i,
  /\bfree money\b/i,
  /\b(?:buy|sell)\b/i,
  /\b(?:act now|don't miss|hurry)\b/i,
];

/** Spelled-out quantities would bypass the digit check. "one" is left out: it is mostly a pronoun. */
const NUMBER_WORDS =
  /\b(?:zero|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fifteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundred|thousand|million|billion|trillion|dozen|half|twice|double|triple|quadruple)\b/i;

const ACCOUNT_ID = /\b\d+\.\d+\.\d+\b/g;
const DATE = /\b\d{4}-\d{2}-\d{2}\b/g;
const HEX = /\b(?:0x)?[0-9a-f]{16,}\b/gi;
const NODE_MENTION = /\bnodes?(?:[_ ]?id)?\s*#?\s*(\d+)/gi;
const NUMBER = /\d+(?:,\d{3})*(?:\.\d+)?/g;
/** One numbersUsed entry: a number, optionally with a percent sign. */
const LISTED_NUMBER = /^\d+(?:,\d{3})*(?:\.\d+)?%?$/;

/** "1,074,882" → "1074882"; "2.00" → "2"; "0.870" → "0.87". */
function normaliseNumber(s: string): string {
  let n = s.replaceAll(",", "");
  if (n.includes(".")) n = n.replace(/0+$/, "").replace(/\.$/, "");
  n = n.replace(/^0+(?=\d)/, "");
  return n;
}

interface Allowed {
  literals: string[];
  accountIds: Set<string>;
  nodeIds: Set<string>;
  numbers: Set<string>;
}

function allowedFrom(facts: DecisionFacts): Allowed {
  const literals = [facts.snapshotHash, facts.algoVersion, facts.date]
    .filter((s) => s.length > 0)
    .sort((a, b) => b.length - a.length);
  const accountIds = new Set(
    [facts.accountId, facts.currentNodeAccountId, facts.move?.toNodeAccountId].filter(
      (s): s is string => typeof s === "string",
    ),
  );
  const nodeIds = new Set(
    [facts.currentNodeId, facts.move?.fromNodeId, facts.move?.toNodeId]
      .filter((n): n is number => typeof n === "number")
      .map(String),
  );
  const numbers = new Set<string>();
  const walk = (v: unknown): void => {
    if (typeof v === "number") numbers.add(normaliseNumber(String(v)));
    else if (typeof v === "string") {
      if (literals.includes(v) || accountIds.has(v)) return;
      for (const m of v.matchAll(NUMBER)) numbers.add(normaliseNumber(m[0]));
    } else if (Array.isArray(v)) v.forEach(walk);
    else if (v !== null && typeof v === "object") Object.values(v).forEach(walk);
  };
  walk(facts);
  return { literals, accountIds, nodeIds, numbers };
}

interface TextCheck {
  problems: string[];
  /** Numbers written in the text, as written, outside IDs, the date and the hash. */
  numbers: string[];
}

function checkText(field: string, text: string, allowed: Allowed): TextCheck {
  const out: string[] = [];
  for (const re of ADVICE) {
    const m = re.exec(text);
    if (m) out.push(`${field}: advice language "${m[0]}"`);
  }
  const word = NUMBER_WORDS.exec(text);
  if (word) out.push(`${field}: spelled-out quantity "${word[0]}"`);
  if (/[<>]|https?:|www\./i.test(text)) out.push(`${field}: markup or link`);
  if (/[$€£¥]|\b(?:usd|eur|gbp)\b/i.test(text)) out.push(`${field}: currency other than HBAR`);

  let rest = text;
  for (const lit of allowed.literals) rest = rest.split(lit).join(" ");
  rest = rest.replace(ACCOUNT_ID, (id) => {
    if (!allowed.accountIds.has(id)) out.push(`${field}: account ID ${id} is not in the facts`);
    return " ";
  });
  rest = rest.replace(DATE, (d) => {
    out.push(`${field}: date ${d} is not in the facts`);
    return " ";
  });
  rest = rest.replace(HEX, (h) => {
    out.push(`${field}: hash ${h} is not the snapshot hash`);
    return " ";
  });
  for (const m of rest.matchAll(NODE_MENTION)) {
    const id = m[1] ?? "";
    if (!allowed.nodeIds.has(normaliseNumber(id))) out.push(`${field}: node ${id} is not in the facts`);
  }
  const numbers: string[] = [];
  for (const m of rest.matchAll(NUMBER)) {
    numbers.push(m[0]);
    if (!allowed.numbers.has(normaliseNumber(m[0]))) out.push(`${field}: number ${m[0]} is not in the facts`);
    const next = rest.charAt((m.index ?? 0) + m[0].length);
    if (/[a-z]/i.test(next)) out.push(`${field}: number ${m[0]} has a suffix "${next}"`);
  }
  return { problems: out, numbers };
}

/** numbersUsed must be exactly the numbers written (compared normalised), each one a fact. */
function numbersUsedProblems(
  listed: readonly string[],
  written: readonly string[],
  allowed: Allowed,
): string[] {
  const out: string[] = [];
  const listedSet = new Set<string>();
  listed.forEach((entry, i) => {
    if (!LISTED_NUMBER.test(entry)) {
      out.push(`numbersUsed.${i}: "${entry}" is not a single number`);
      return;
    }
    const n = normaliseNumber(entry.replace(/%$/, ""));
    listedSet.add(n);
    if (!allowed.numbers.has(n)) out.push(`numbersUsed.${i}: ${entry} is not in the facts`);
  });
  const writtenSet = new Set(written.map(normaliseNumber));
  for (const w of written)
    if (!listedSet.has(normaliseNumber(w))) out.push(`numbersUsed: ${w} is written but not listed`);
  listed.forEach((entry, i) => {
    if (LISTED_NUMBER.test(entry) && !writtenSet.has(normaliseNumber(entry.replace(/%$/, ""))))
      out.push(`numbersUsed.${i}: ${entry} is listed but not written`);
  });
  return out;
}

/**
 * Why an explanation must not be shown; empty when it may be. Fails closed: schema errors, any number
 * that is not one of the facts' display strings (thousands separators and trailing zeros ignored),
 * a numbersUsed list that differs from the numbers written, account, node or hash IDs not in the
 * facts, other dates, advice language, markup and other currencies. IDs, the date, the algo version
 * and the snapshot hash are not numbers. A number is checked against the whole facts set, not
 * against its role in the sentence.
 */
export function explanationProblems(explanation: unknown, facts: DecisionFacts): string[] {
  try {
    const parsed = ExplanationSchema.safeParse(explanation);
    if (!parsed.success)
      return parsed.error.issues.map((i) => `schema: ${i.path.join(".") || "(root)"}: ${i.message}`);
    const e = parsed.data;
    const allowed = allowedFrom(facts);
    const checks = [
      checkText("summary", e.summary, allowed),
      ...e.steps.map((t, i) => checkText(`steps.${i}`, t, allowed)),
    ];
    const problems = [
      ...checks.flatMap((c) => c.problems),
      ...numbersUsedProblems(
        e.numbersUsed,
        checks.flatMap((c) => c.numbers),
        allowed,
      ),
    ];
    return [...new Set(problems)];
  } catch (err) {
    return [`guard error: ${err instanceof Error ? err.message : String(err)}`];
  }
}

function nodeName(id: number, accountId: string | null): string {
  return accountId ? `node ${id} (${accountId})` : `node ${id}`;
}

function situation(f: DecisionFacts): { summary: string; details: string[] } {
  const acct = `Account ${f.accountId}`;
  const node = f.currentNodeId === null ? "no node" : nodeName(f.currentNodeId, f.currentNodeAccountId);
  const full = f.networkApr ?? "the full rate";
  const loss =
    f.lossPerDayHbar !== null && f.lossPerYearHbar !== null
      ? `That is about ${f.lossPerDayHbar} HBAR a day, or ${f.lossPerYearHbar} HBAR a year, of reward not earned on ${f.stakeHbar} HBAR.`
      : undefined;
  const withLoss = (...lines: (string | undefined)[]) => lines.filter((l): l is string => l !== undefined);

  switch (f.segment) {
    case "removed":
      return {
        summary: `${acct} is staked to ${node}, which is no longer in the network, so it earns ${f.currentApr ?? ""} APR instead of the full ${full} APR.`,
        details: withLoss(
          loss,
          f.pendingRewardPhantom
            ? "The pending reward shown for this account is never paid, because its node is gone."
            : undefined,
        ),
      };
    case "over-cap":
      return {
        summary: `${acct} is staked to ${node}, which holds more stake than its cap, so it pays a diluted ${f.currentApr ?? ""} APR instead of the full ${full} APR.`,
        details: withLoss(loss),
      };
    case "stale":
      return {
        summary: `${acct} has not been paid staking rewards for ${f.unpaidDays ?? ""} days. It is staked to ${node}.`,
        details: [
          `Rewards for periods older than ${f.rules.forfeitAfterDays} days are dropped when they are finally paid, so accounts unpaid for more than ${f.rules.staleAfterDays} days are flagged.`,
        ],
      };
    case "watch":
      return {
        summary: `${acct} earns the full ${full} APR on ${node}, but that node is close to its cap.`,
        details: ["If more stake arrives at the node, its rate can fall below the full rate."],
      };
    case "declined":
      return {
        summary: `${acct} has declined staking rewards, so by its own setting it earns nothing from staking.`,
        details: [],
      };
    case "not-node-staked":
      return { summary: `${acct} is not staked to a node, so it earns no staking reward.`, details: [] };
    case "fine":
      return { summary: `${acct} earns the full ${full} APR on ${node}.`, details: [] };
    case null:
      return {
        summary: `${acct} has a proposed stake move for the ${f.date} staking period.`,
        details: [],
      };
  }
}

/** Why a move forfeits 0: the forfeit rule (V8 may set it to 0 days) or a node paying nothing. */
function noForfeit(f: DecisionFacts): string {
  return f.rules.forfeitDays === "0"
    ? "Nothing is forfeited on the switch day under the current forfeit rule."
    : "Nothing is forfeited on the switch day, because the current node pays nothing.";
}

function decision(f: DecisionFacts): string[] {
  const m = f.move;
  if (m) {
    const lines = [
      `${f.checkerPick ? "The rule's pick" : "Proposed move"}: ${m.stakeHbar} HBAR from node ${m.fromNodeId} to ${nodeName(m.toNodeId, m.toNodeAccountId)}, projected to pay ${m.newApr} APR after the move.`,
    ];
    if (m.forfeitHbar === "0")
      lines.push(`${noForfeit(f)} The projected gain is about ${m.dailyGainHbar} HBAR a day.`);
    else
      lines.push(
        `The switch day forfeits about ${m.forfeitHbar} HBAR. At about ${m.dailyGainHbar} HBAR a day more, that is recovered in ${m.breakevenDays ?? "an unknown number of"} days.`,
      );
    return lines;
  }
  switch (f.outcome) {
    case "too-large":
      return [
        `No single node has room for the whole ${f.stakeHbar} HBAR under its capacity buffer, so a move would need a split.`,
      ];
    case "no-capacity":
      return ["No eligible node has room for the whole stake in this period."];
    case "moved-recently":
      return [`The account moved recently, and ${f.algoVersion} allows only a limited number of moves.`];
    case "no-stake":
      return ["The account holds less than one whole HBAR, and rewards count whole HBAR only."];
    case "not-staked-to-node":
    case "declines-reward":
      return ["Restaker only moves accounts that are staked to a node and accept rewards."];
    default:
      break;
  }
  switch (f.verdict) {
    case "move": {
      if (f.eligibleTargets === "0")
        return [
          `No single node has room for the whole ${f.stakeHbar} HBAR under its capacity buffer, so a move would need a split.`,
        ];
      const cost =
        f.switchCostHbar === "0"
          ? noForfeit(f)
          : `The switch day forfeits about ${f.switchCostHbar ?? ""} HBAR, recovered in ${f.breakevenDays ?? "an unknown number of"} days.`;
      return [
        `A node paying the full ${f.networkApr ?? ""} APR would add about ${f.lossPerDayHbar ?? ""} HBAR a day. ${f.eligibleTargets ?? ""} nodes have room for this stake.`,
        cost,
      ];
    }
    case "below-min-gain":
      return [
        `No move: over ${f.rules.horizonDays} days the extra reward would not reach ${f.rules.minGainMultiple} times the reward forfeited on the switch day.`,
      ];
    case "below-hysteresis":
      return [
        `No move: the rate gap is smaller than ${f.rules.hysteresis} of the full rate, the minimum gap before a move.`,
      ];
    case "no-gain":
      return f.segment === "declined" || f.segment === "not-node-staked"
        ? ["Restaker only moves accounts that are staked to a node and accept rewards."]
        : ["No move: the current node already pays the full rate."];
  }
}

/** The line the UI appends to every explanation: NOT_ADVICE plus the decision's provenance. */
export function explanationDisclaimer(facts: DecisionFacts): string {
  return `${NOT_ADVICE} Figures are estimates from the ${facts.date} snapshot (${facts.algoVersion}, snapshot ${facts.snapshotHash}), and node rates change daily.`;
}

export interface ExplainedDecision {
  explanation: Explanation;
  /** Always shown with the explanation; not part of the LLM output. */
  disclaimer: string;
}

/** The no-LLM fallback. Deterministic, built only from the facts, and passes `explanationProblems`. */
export function templateExplanation(facts: DecisionFacts): ExplainedDecision {
  const { summary, details } = situation(facts);
  const steps = [...details, ...decision(facts)].slice(0, 4);
  const allowed = allowedFrom(facts);
  const written = [summary, ...steps].flatMap((t) => checkText("template", t, allowed).numbers);
  const numbersUsed: string[] = [];
  const seen = new Set<string>();
  for (const n of written) {
    const key = normaliseNumber(n);
    if (seen.has(key)) continue;
    seen.add(key);
    numbersUsed.push(n);
  }
  return {
    explanation: ExplanationSchema.parse({ summary, steps, numbersUsed }),
    disclaimer: explanationDisclaimer(facts),
  };
}

export interface ExplanationChoice extends ExplainedDecision {
  source: "llm" | "template";
  /** Why the LLM candidate was rejected; empty when it was used. */
  problems: string[];
}

/** Uses the LLM candidate (object or JSON text) only if the guard passes it; otherwise the template. */
export function chooseExplanation(candidate: unknown, facts: DecisionFacts): ExplanationChoice {
  let value = candidate;
  if (typeof candidate === "string") {
    try {
      value = JSON.parse(candidate) as unknown;
    } catch {
      return { ...templateExplanation(facts), source: "template", problems: ["not JSON"] };
    }
  }
  const problems = explanationProblems(value, facts);
  const parsed = ExplanationSchema.safeParse(value);
  if (problems.length === 0 && parsed.success)
    return { explanation: parsed.data, disclaimer: explanationDisclaimer(facts), source: "llm", problems };
  return { ...templateExplanation(facts), source: "template", problems };
}

/** System and user messages for an explanation call. The facts JSON is the only context passed. */
export function explanationPrompt(facts: DecisionFacts): { system: string; user: string } {
  const system = [
    "You explain one staking decision for a Hedera HBAR holder in plain English.",
    "The decision was made by deterministic code. You only describe it; you never compute anything.",
    "Use only the facts JSON in the user message. Do not add outside knowledge.",
    "Rules:",
    "- Every number you write must appear in the facts exactly as written there. Do not round, add, convert or estimate. Write no number words.",
    "- Mention only the account IDs and node IDs that appear in the facts.",
    "- No advice or promises: do not write 'you should', 'we recommend', 'guaranteed', 'risk-free' or 'will earn'.",
    "- Plain text only: no markup, links or currency other than HBAR.",
    "- summary is one or two sentences; steps are 1 to 4 short lines.",
    "- numbersUsed lists every number you wrote in summary and steps (node IDs included; account IDs, the date and the snapshot hash excluded), each once, and nothing else.",
    "- Do not add a disclaimer: one is always shown with your text.",
    "Reply with JSON only, matching this schema (no other keys):",
    JSON.stringify(z.toJSONSchema(ExplanationSchema)),
    "Text that breaks a rule is discarded and replaced by a fixed template.",
  ].join("\n");
  return { system, user: `Decision facts:\n${JSON.stringify(facts, null, 2)}` };
}
