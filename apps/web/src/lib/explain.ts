import {
  buildDecisionFacts,
  type CheckResult,
  type DecisionFacts,
  type ExplainedDecision,
  type Proposal,
  templateExplanation,
  TINYBARS_PER_HBAR,
  WF_V1_ALGO_VERSION,
  type Wire,
} from "@restaker/core";

/**
 * "Why this node" (build plan Section 3.5) for the checker's result: the deterministic template only.
 *
 * No LLM is called from the web. The LLM path (`chooseExplanation(candidate, facts)` in @restaker/core)
 * needs an API-side endpoint that holds the inference key and pays for the call (Rhizo over x402, or
 * the Anthropic API) and returns a candidate for the guard to check. That endpoint is not built.
 */

const WIRE_BIGINT = /^-?(?:0|[1-9]\d*)$/;

/** A bigint sent over the wire as a decimal string (toWire). Only canonical integers are accepted. */
export function parseWireBigint(s: string): bigint {
  if (!WIRE_BIGINT.test(s)) throw new Error(`not a wire integer: ${JSON.stringify(s)}`);
  return BigInt(s);
}

/** The API's check result with its bigints restored. */
export function checkFromWire(w: Wire<CheckResult>): CheckResult {
  return {
    accountId: w.accountId,
    period: w.period,
    segment: w.segment,
    stakedNodeId: w.stakedNodeId,
    nodeAccountId: w.nodeAccountId,
    stakeHbar: parseWireBigint(w.stakeHbar),
    networkRate: parseWireBigint(w.networkRate),
    currentRate: parseWireBigint(w.currentRate),
    lossPerDay: parseWireBigint(w.lossPerDay),
    lossPerYear: parseWireBigint(w.lossPerYear),
    verdict: w.verdict,
    switchCost: parseWireBigint(w.switchCost),
    breakevenDays: w.breakevenDays === undefined ? undefined : parseWireBigint(w.breakevenDays),
    unpaidDays: w.unpaidDays,
    pendingRewardPhantom: w.pendingRewardPhantom,
    targets: w.targets.map((t) => ({
      nodeId: t.nodeId,
      accountId: t.accountId,
      description: t.description,
      room: parseWireBigint(t.room),
      fillBps: parseWireBigint(t.fillBps),
    })),
  };
}

/**
 * The rule's pick (the check's first target, least full first) as the proposal-shaped input
 * `buildDecisionFacts` takes; null unless the verdict is "move" and some node has room.
 *
 * Every field is exact from the check, with two notes:
 * - `stake`: the check carries whole HBAR only (`stakeHbar`), not the tinybar balance. The facts show
 *   whole HBAR only (displayWholeHbar), so whole HBAR × 10^8 displays exactly the same.
 * - `rateNew`: the check lists a node only if it has room for the whole stake under the β buffer, so
 *   after the move it stays under max_stake and pays the full rate R (nodeRate). Then the daily gain is
 *   whole HBAR × (R − current rate), which is the check's `lossPerDay`, and the forfeit and break-even
 *   are the check's `switchCost` and `breakevenDays` (moveEconomics with the same rates).
 * The check applies only snapshot eligibility. The allocator's other wf-v1 filters (recent node update,
 * node age, per-period budget) need archive history, so its stored proposal can name another node.
 */
export function pickFromCheck(check: CheckResult, snapshotHash: string): Proposal | null {
  const to = check.targets[0];
  if (check.verdict !== "move" || to === undefined || check.stakedNodeId === null) return null;
  return {
    clientId: check.accountId,
    accountId: check.accountId,
    fromNode: check.stakedNodeId,
    fromRemoved: check.segment === "removed",
    toNode: to.nodeId,
    stake: check.stakeHbar * TINYBARS_PER_HBAR,
    rateOld: check.currentRate,
    rateNew: check.networkRate,
    projectedDailyGain: check.lossPerDay,
    forfeit: check.switchCost,
    breakevenDays: check.breakevenDays,
    algoVersion: WF_V1_ALGO_VERSION,
    snapshotHash,
    period: check.period,
  };
}

/** Decision facts for the rule's pick; null when there is nothing to explain (no move, or no target). */
export function pickFacts(wire: Wire<CheckResult>, snapshotHash: string): DecisionFacts | null {
  const check = checkFromWire(wire);
  const proposal = pickFromCheck(check, snapshotHash);
  return proposal ? buildDecisionFacts({ check, proposal, snapshotHash, checkerPick: true }) : null;
}

/** The template explanation of the rule's pick, with its disclaimer; null as for pickFacts. */
export function explainPick(wire: Wire<CheckResult>, snapshotHash: string): ExplainedDecision | null {
  const facts = pickFacts(wire, snapshotHash);
  return facts ? templateExplanation(facts) : null;
}
