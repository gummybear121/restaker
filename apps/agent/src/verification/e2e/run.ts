/**
 * The testnet end-to-end run (build plan Phase 2 test plan): propose → bytes → wallet sign → reconcile
 * → trigger → assess → pull → HCS, each step through the product's own code:
 *   setup      the funder creates a holder account staked to --from-node (key derived, never stored)
 *   propose    wf-v1 (allocateWfV1) over a snapshot built from the live testnet mirror; when it
 *              proposes nothing (testnet nodes are all over max_stake), a direct proposal row
 *   move       prepareStakeMove bytes, checked with stakeMoveProblems and decoded, then signed by the
 *              holder's in-memory key (standing in for the wallet) and sent
 *   reconcile  runReconcile against the testnet mirror with an in-memory ReconcileStore; must close
 *              the proposal as executed, path direct, with the move's transaction
 *   trigger    buildSignedPayoutTrigger signed by the funder as agent, confirmPayoutTrigger
 *   allowance  the holder approves a small HBAR allowance to the agent; read back from the mirror
 *   assess     assessFee over one nominal period (see NOMINAL_RATE_GAP), feeAssessmentId
 *   pull       pullLimit (spend-limit policy), buildSignedFeePull, confirmFeePull
 *   topic      a run-specific topic (submit key = funder, no admin key), or --topic
 *   hcs        move_executed (the reconciler's payload), payout_trigger, allowance, fee_assessed and
 *              fee_collected, each submitted with buildSignedLedgerMessage and confirmed byte-for-byte
 * A failed check is final: it is recorded in the state file, nothing after it is sent, and a re-run
 * reports it. Errors that say nothing about the product (mirror lag, busy node) leave the run
 * resumable: re-run the same command.
 */
import { createHash } from "node:crypto";
import {
  AccountAllowanceApproveTransaction,
  AccountId,
  Hbar,
  PrivateKey,
  PublicKey,
  Timestamp,
  TopicCreateTransaction,
  Transaction,
  TransactionId,
} from "@hiero-ledger/sdk";
import {
  DEFAULT_FEE_TERMS,
  SIGNING_CLOSES_SECOND_OF_DAY,
  allocateWfV1,
  allowanceLedgerMessage,
  assessFee,
  base64ToBytes,
  buildSnapshot,
  encodeLedgerMessage,
  feeAssessedLedgerMessage,
  feeAssessmentId,
  feeCollectedLedgerMessage,
  hbarToTinybar,
  mirrorTimestampSeconds,
  moveExecutedLedgerMessage,
  moveRoomProblem,
  payoutTriggerLedgerMessage,
  periodOf,
  periodStartSeconds,
  pullLimit,
  signingOpen,
  stakeMoveParamsAt,
  stakeMoveProposalMemo,
  stakeMoveProblems,
  wholeHbar,
  type FeeAssessment,
  type LedgerMessage,
  type Snapshot,
  type StakeMoveParams,
} from "@restaker/core";
import type { CloseResult, OpenProposalRow, ProposalClose } from "@restaker/db";
import {
  PUBLIC_TESTNET_MIRROR,
  buildSignedFeePull,
  buildSignedLedgerMessage,
  buildSignedPayoutTrigger,
  checkLedgerTopic,
  confirmFeePull,
  confirmLedgerMessage,
  confirmPayoutTrigger,
  feeMemo,
  fetchCryptoAllowance,
  inspectFeeTransfer,
  inspectLedgerMessage,
  inspectPayoutTrigger,
  isNotFound,
  prepareStakeMove,
  type LedgerSigner,
} from "@restaker/hedera";
import { accountIdHolderRef, runReconcile, type ReconcileStore } from "../../jobs/reconcile.ts";
import { localSigner as agentLocalSigner } from "../../signers.ts";
import { derivedKey, type Funder } from "../testnet-staking/env.ts";
import { publishedRates } from "../testnet-staking/mirror.ts";
import { rateKey, retryIfFailed, succeeded, type TxStep } from "../testnet-staking/state.ts";
import {
  NotYetError,
  PreconditionError,
  currentPeriod,
  onlySigner,
  periodStart,
  pushRead,
  rateLookup,
  readAccount,
  requireFunderBalance,
  type Session,
  type StageContext,
} from "../testnet-staking/steps.ts";
import { createAccount, describeTx, type TxFrame, type TxSummary } from "../testnet-staking/tx.ts";
import { nodeFor, pollMirror, sendOnce, type SendOutcome } from "./send.ts";
import { LEDGER_TYPES, type E2EProposal, type E2EState, type LedgerType } from "./state.ts";

export const CREATE_MAX_FEE = hbarToTinybar(5n);
export const TOPIC_MAX_FEE = hbarToTinybar(5n);
export const APPROVE_MAX_FEE = hbarToTinybar(1n);
/** What the funder needs on top of the holder's initial balance: create, topic, trigger, pull, 5 messages. */
export const FUNDER_OVERHEAD = hbarToTinybar(12n);
/**
 * The assessment is nominal. A move made today has no rewarded period yet, so there is no realised
 * extra reward to charge. The harness assesses one period (the move's day D) with the new node paying
 * this many tinybar per HBAR more than the old node's published rate: with 10 HBAR that is 100 tinybar
 * of extra reward and a 15 tinybar fee. It exercises assessFee, the ids, the pull and the messages,
 * not the economics.
 */
export const NOMINAL_RATE_GAP = 10n;
export const PAYOUT_REASON = "pre_assessment";
/** Stand-ins used only to preview later steps in a dry run that has no holder or topic yet. */
export const PREVIEW_HOLDER = "0.0.999999991";
export const PREVIEW_TOPIC = "0.0.999999992";

export type StepName =
  "setup" | "propose" | "move" | "reconcile" | "trigger" | "allowance" | "assess" | "pull" | "topic" | "hcs";
export const STEP_NAMES: readonly StepName[] = [
  "setup",
  "propose",
  "move",
  "reconcile",
  "trigger",
  "allowance",
  "assess",
  "pull",
  "topic",
  "hcs",
];

export interface TxEvidence {
  key: string;
  transactionId: string;
  status: string;
  consensusTimestamp?: string;
  mirrorUrl: string;
}

export interface StepReport {
  step: StepName;
  status: "pass" | "fail" | "dry-run";
  txs: TxEvidence[];
  lines: string[];
  detail?: Record<string, unknown>;
}

/** A check failed: the run stops here and the failure is recorded as final. */
export class StepFailed extends Error {
  override name = "StepFailed";
  readonly step: StepName;
  readonly txs: TxEvidence[];

  constructor(step: StepName, reason: string, txs: TxEvidence[] = []) {
    super(reason);
    this.step = step;
    this.txs = txs;
  }
}

export interface NamedSigner extends LedgerSigner {
  key: PrivateKey;
}

/** The agent's local signer (signers.ts), keeping the key for steps that need it directly. */
export function localSigner(key: PrivateKey): NamedSigner {
  return { key, ...agentLocalSigner(key) };
}

/**
 * The holder's key: Ed25519 from sha256(label ‖ funder raw key), label naming the run. Never written
 * anywhere; a resumed run (another process, the next day) derives the same key from the same env.
 * Without the funder key (dry run) a throwaway key stands in.
 */
export function holderKeyFor(funder: Funder, runId: string): PrivateKey {
  return funder.key ? derivedKey(funder.key, `restaker:e2e:holder:${runId}`) : PrivateKey.generateED25519();
}

/** Values later steps use in a dry run, where nothing reaches the chain. */
interface Preview {
  holder?: string;
  moveTx?: string;
  triggerTx?: string;
  approveTx?: string;
  pullTx?: string;
  topic?: string;
}

export interface RunContext {
  s: Session<E2EState>;
  funderSigner: NamedSigner;
  holderKey: PrivateKey;
  /** Submit nodes: the mirror's node list limited to the SDK address book. */
  nodes: readonly string[];
  preview: Preview;
}

const mirrorUrl = (txId: string) => `${PUBLIC_TESTNET_MIRROR.baseUrl}/api/v1/transactions/${txId}`;

function txEvidence(step: TxStep): TxEvidence {
  return {
    key: step.key,
    transactionId: step.txId,
    status: step.precheck ? `${step.status} (precheck)` : step.status,
    ...(step.consensusTimestamp ? { consensusTimestamp: step.consensusTimestamp } : {}),
    mirrorUrl: step.mirror?.url ?? mirrorUrl(step.txId),
  };
}

function outcomeEvidence(key: string, out: SendOutcome): TxEvidence {
  if (out.kind === "final") return txEvidence(out.step);
  return {
    key,
    transactionId: out.summary.transactionId,
    status: "dry-run",
    mirrorUrl: mirrorUrl(out.summary.transactionId),
  };
}

function stepTxs(st: E2EState, keys: readonly string[]): TxEvidence[] {
  return keys.flatMap((k) => {
    const step = st.steps[k];
    return step ? [txEvidence(step)] : [];
  });
}

let validStartOffset = 0;
/** 5 s in the past, never twice the same millisecond in one process (unique transaction IDs). */
function validStart(ctx: StageContext): Date {
  validStartOffset = (validStartOffset + 1) % 1000;
  return new Date(ctx.now().getTime() - 5_000 + validStartOffset);
}

function frame(c: RunContext, key: string, payer: string, maxFeeTinybar: bigint, memo: string): TxFrame {
  return {
    payer,
    validStart: validStart(c.s.ctx),
    nodeAccountIds: [nodeFor(c.s.state, key, c.nodes)],
    maxFeeTinybar,
    memo,
  };
}

function holderOf(c: RunContext): string {
  return c.s.state.holder ?? c.preview.holder ?? PREVIEW_HOLDER;
}

function requireSigningOpen(ctx: StageContext): void {
  if (signingOpen(ctx.now())) return;
  throw new NotYetError(
    "moves are not proposed or signed after 23:45 UTC (signing close)",
    new Date(periodStart(currentPeriod(ctx) + 1).getTime() + 5 * 60_000),
  );
}

/** Mirror consensus timestamp → its whole second as a Date (what core's builders put in `ts`). */
function consensusDate(ts: string): Date {
  return new Date(mirrorTimestampSeconds(ts) * 1000);
}

// ── 1. setup ────────────────────────────────────────────────────────────────

export async function setupStep(c: RunContext): Promise<StepReport> {
  const { s } = c;
  const st = s.state;
  const lines: string[] = [];
  const holderPk = c.holderKey.publicKey.toStringDer();
  if (!st.holder) {
    const need = BigInt(st.holderTinybar) + FUNDER_OVERHEAD;
    if (s.ctx.execute) await requireFunderBalance(s, need);
    else {
      try {
        const f = await readAccount(s, st.funder, "funder before setup");
        if (f.balance.balance < need)
          lines.push(`WARNING: funder has ${f.balance.balance} tinybar; --execute needs ${need}`);
      } catch (err) {
        lines.push(`WARNING: could not read the funder on the mirror: ${String(err)}`);
      }
    }
    retryIfFailed(st, "create:holder");
    const out = await sendOnce(s, {
      key: "create:holder",
      build: async () => {
        const tx = createAccount(
          frame(c, "create:holder", st.funder, CREATE_MAX_FEE, `restaker:e2e:${st.runId}`),
          {
            key: c.holderKey.publicKey,
            initialBalanceTinybar: BigInt(st.holderTinybar),
            stakedNodeId: st.fromNode,
            accountMemo: `restaker e2e holder ${st.runId}`,
          },
        );
        await tx.sign(c.funderSigner.key);
        return tx;
      },
      check: onlySigner(c.funderSigner.publicKey),
    });
    if (out.kind === "dry-run") {
      c.preview.holder = PREVIEW_HOLDER;
      lines.push(
        `[dry run] create holder: ${out.summary.create?.initialBalanceTinybar} tinybar staked to node ${st.fromNode}, key ${holderPk}`,
      );
      return { step: "setup", status: "dry-run", txs: [outcomeEvidence("create:holder", out)], lines };
    }
    const entity = out.record?.entity_id;
    if (!succeeded(out.step) || !entity)
      throw new PreconditionError(`create:holder ended ${out.step.status}; re-run to retry`);
    st.holder = entity;
    st.holderPublicKey = holderPk;
    s.save();
  }
  const holder = st.holder;
  if (!st.proposal) {
    const account = await pollMirror(s.ctx, async () => {
      try {
        const a = await readAccount(s, holder, "holder after setup");
        return a.staked_node_id === st.fromNode ? a : null;
      } catch (err) {
        if (isNotFound(err)) return null;
        throw err;
      }
    });
    if (!account)
      throw new NotYetError(
        `holder ${holder} is not on the mirror staked to node ${st.fromNode} yet`,
        new Date(s.ctx.now().getTime() + 60_000),
      );
    s.save();
  }
  lines.push(
    `holder ${holder} created and staked to node ${st.fromNode} (key ${st.holderPublicKey ?? holderPk})`,
  );
  return {
    step: "setup",
    status: "pass",
    txs: stepTxs(st, ["create:holder"]),
    lines,
    detail: { holder, holderPublicKey: st.holderPublicKey, fromNode: st.fromNode },
  };
}

// ── 2. propose ──────────────────────────────────────────────────────────────

function sha256Hex(parts: readonly string[]): string {
  return createHash("sha256").update(parts.join("\n"), "utf8").digest("hex");
}

export function proposalId(runId: string): string {
  return `e2e-${runId}`;
}

function proposalReport(p: E2EProposal, status: StepReport["status"]): StepReport {
  return {
    step: "propose",
    status,
    txs: [],
    lines: [
      `proposal ${p.id} (${p.source}): ${p.accountId} node ${p.fromNode} → ${p.toNode}, period ${p.pd}, expires ${p.expiresAt}`,
      `wf-v1: ${p.allocator}; room: ${p.room}`,
    ],
    detail: { proposal: p },
  };
}

export async function proposeStep(c: RunContext): Promise<StepReport> {
  const { s } = c;
  const st = s.state;
  if (st.proposal) return proposalReport(st.proposal, "pass");
  requireSigningOpen(s.ctx);
  const holder = holderOf(c);
  const pd = currentPeriod(s.ctx);
  const id = proposalId(st.runId);

  const { read: stakeRead } = await s.ctx.mirror.stake();
  pushRead(st, `network/stake propose ${pd}`, stakeRead);
  const { nodes, reads } = await s.ctx.mirror.nodes();
  for (const r of reads) pushRead(st, `network/nodes propose ${pd}`, r);
  for (const r of publishedRates(nodes)) st.rates[rateKey(r.nodeId, r.period)] = r.rate.toString();
  const snapshotHash = sha256Hex([stakeRead.text, ...reads.map((r) => r.text)]);

  let stake = BigInt(st.holderTinybar);
  if (st.holder) {
    const a = await readAccount(s, st.holder, "holder at propose");
    if (a.staked_node_id !== st.fromNode)
      throw new PreconditionError(`holder ${st.holder} is on node ${a.staked_node_id}, not ${st.fromNode}`);
    stake = a.balance.balance;
  }

  const accountOf = new Map(nodes.map((n) => [n.node_id, n.node_account_id]));
  const reachable = (nodeId: number) => {
    const account = accountOf.get(nodeId);
    return account !== undefined && c.nodes.includes(account);
  };
  let snapshot: Snapshot | undefined;
  let allocator: string;
  let toNode: number | undefined;
  try {
    snapshot = buildSnapshot(
      stakeRead.text,
      reads.map((r) => r.text),
    );
    const result = allocateWfV1({
      snapshot,
      snapshotHash,
      clients: [{ clientId: id, accountId: holder, stakedNodeId: st.fromNode, stake, declineReward: false }],
    });
    const p = result.proposals[0];
    if (p && reachable(p.toNode) && p.toNode !== st.fromNode) {
      toNode = p.toNode;
      allocator = `proposal to node ${p.toNode} (gain ${p.projectedDailyGain} tinybar/day)`;
    } else if (p) allocator = `proposal to node ${p.toNode}, which the SDK cannot reach`;
    else allocator = `no proposal (${result.skipped.map((k) => k.reason).join(", ") || "no reason given"})`;
  } catch (err) {
    allocator = `could not run: ${err instanceof Error ? err.message : String(err)}`;
  }
  const source = toNode === undefined ? "direct" : "allocator";
  if (toNode === undefined) {
    toNode = nodes
      .map((n) => n.node_id)
      .sort((a, b) => a - b)
      .find((n) => n !== st.fromNode && reachable(n));
  }
  if (toNode === undefined) throw new PreconditionError("no reachable testnet node other than --from-node");
  const room = snapshot ? (moveRoomProblem(snapshot, [], toNode, stake) ?? "fits") : "no snapshot";

  const proposal: E2EProposal = {
    id,
    pd,
    accountId: holder,
    fromNode: st.fromNode,
    toNode,
    expiresAt: new Date((periodStartSeconds(pd) + SIGNING_CLOSES_SECOND_OF_DAY) * 1000).toISOString(),
    stake: stake.toString(),
    source,
    allocator,
    room,
    snapshotHash,
  };
  // In a dry run the state is never written, so later steps can preview against this proposal.
  st.proposal = proposal;
  s.save();
  return proposalReport(proposal, s.ctx.execute ? "pass" : "dry-run");
}

// ── 3–4. bytes, wallet sign, send ───────────────────────────────────────────

/**
 * Params for the proposal's move, as the API prepares a move for a stored proposal (task C1): the
 * per-proposal memo `restaker:move:<id>` and the valid duration that goes with it (120 s).
 */
export function moveParams(
  p: Pick<E2EProposal, "id" | "accountId" | "toNode">,
  submitNodeAccountId: string,
  now: Date,
): { params: StakeMoveParams; memoKind: "proposal-id" | "v1" } {
  const params = stakeMoveParamsAt(
    { holder: p.accountId, targetNodeId: p.toNode, submitNodeAccountId, memo: stakeMoveProposalMemo(p.id) },
    now,
  );
  return { params, memoKind: "proposal-id" };
}

/** What the decoded, unsigned bytes must say (the web app rebuilds and compares; this decodes). */
export function moveBytesProblems(summary: TxSummary, p: E2EProposal, memo: string): string[] {
  const problems: string[] = [];
  if (summary.kind !== "CryptoUpdateAccount") problems.push(`bytes are a ${summary.kind}`);
  if (summary.payer !== p.accountId) problems.push(`payer is ${summary.payer}, not the holder`);
  if (summary.update?.account !== p.accountId) problems.push(`updates ${summary.update?.account}`);
  if (summary.update?.stakedNodeId !== p.toNode)
    problems.push(`stakes to ${summary.update?.stakedNodeId}, not ${p.toNode}`);
  if (summary.update?.accountMemo !== null) problems.push("touches the account memo");
  if (summary.nodeAccountIds.length !== 1) problems.push(`${summary.nodeAccountIds.length} node IDs`);
  if (summary.memo !== memo) problems.push(`memo is "${summary.memo}"`);
  if (summary.signers.length !== 0) problems.push("the prepared bytes already carry a signature");
  return problems;
}

export async function moveStep(c: RunContext): Promise<StepReport> {
  const { s } = c;
  const st = s.state;
  const proposal = st.proposal;
  if (!proposal) throw new Error("move without a proposal");
  const holderPk = c.holderKey.publicKey.toStringDer();
  const lines: string[] = [];
  let bytesNote: Record<string, unknown> | undefined;
  const out = await sendOnce(s, {
    key: "move",
    build: async () => {
      requireSigningOpen(s.ctx);
      if (proposal.pd !== currentPeriod(s.ctx))
        throw new PreconditionError(
          `proposal ${proposal.id} was for period ${proposal.pd} and expired unsent; start a new --run-id`,
        );
      const node = nodeFor(st, "move", c.nodes);
      const { params, memoKind } = moveParams(proposal, node, s.ctx.now());
      // POST /v1/moves/prepare
      const prepared = prepareStakeMove("testnet", params);
      // The client-side checks the web app runs before it asks the wallet to sign.
      const problems = stakeMoveProblems(
        prepared,
        { network: "testnet", holder: proposal.accountId, targetNodeId: proposal.toNode, memo: params.memo },
        s.ctx.now(),
      );
      const tx = Transaction.fromBytes(base64ToBytes(prepared.bytes));
      problems.push(...moveBytesProblems(describeTx(tx), proposal, params.memo));
      if (problems.length > 0) throw new StepFailed("move", `prepared move refused: ${problems.join("; ")}`);
      st.prepared = {
        bytes: prepared.bytes,
        transactionId: prepared.transactionId,
        expiresAt: prepared.expiresAt,
        memo: params.memo,
        memoKind,
      };
      bytesNote = {
        transactionId: prepared.transactionId,
        memo: params.memo,
        memoKind,
        submitNode: node,
        bytesSha256: createHash("sha256").update(base64ToBytes(prepared.bytes)).digest("hex"),
      };
      // The wallet: the holder's key signs the exact bytes the API prepared.
      await tx.sign(c.holderKey);
      return tx;
    },
    check: (summary) => {
      if (summary.payer !== proposal.accountId) throw new Error(`move payer is ${summary.payer}`);
      onlySigner(holderPk)(summary);
    },
  });
  if (out.kind === "dry-run") {
    c.preview.moveTx = out.summary.transactionId;
    lines.push(
      `[dry run] move: ${out.summary.transactionId} memo "${out.summary.memo}" → node ${out.summary.update?.stakedNodeId}, signed by the holder only`,
    );
    return {
      step: "move",
      status: "dry-run",
      txs: [outcomeEvidence("move", out)],
      lines,
      ...(bytesNote ? { detail: bytesNote } : {}),
    };
  }
  const txs = [txEvidence(out.step)];
  if (out.step.status !== "SUCCESS")
    throw new StepFailed("move", `the signed move ended ${out.step.status}`, txs);
  lines.push(
    `move ${out.step.txId} SUCCESS at ${out.step.consensusTimestamp} (memo "${out.step.summary.memo}")`,
  );
  return {
    step: "move",
    status: "pass",
    txs,
    lines,
    detail: {
      prepared: st.prepared
        ? { ...st.prepared, bytes: `${st.prepared.bytes.length} base64 chars` }
        : undefined,
    },
  };
}

// ── 5. reconcile ────────────────────────────────────────────────────────────

/** A ReconcileStore over the one proposal row, recording what the reconciler closes. */
export function memoryReconcileStore(row: OpenProposalRow): ReconcileStore & { closes: ProposalClose[] } {
  const closes: ProposalClose[] = [];
  let open = true;
  return {
    closes,
    listOpenProposals: async () => (open ? [row] : []),
    closeProposal: async (close): Promise<CloseResult> => {
      if (close.proposalId !== row.id) return "not-found";
      if (!open) return "already-closed";
      open = false;
      closes.push(close);
      return "closed";
    },
  };
}

function reconcileReport(st: E2EState): StepReport {
  const r = st.reconcile;
  return {
    step: "reconcile",
    status: r?.passed ? "pass" : "fail",
    txs: stepTxs(st, ["move"]),
    lines: [`reconcile: ${r?.detail ?? "not run"}`],
    ...(r ? { detail: { reconcile: r } } : {}),
  };
}

export async function reconcileStep(c: RunContext): Promise<StepReport> {
  const { s } = c;
  const st = s.state;
  if (st.reconcile) {
    if (!st.reconcile.passed) throw new StepFailed("reconcile", st.reconcile.detail, stepTxs(st, ["move"]));
    return reconcileReport(st);
  }
  const p = st.proposal;
  const move = st.steps["move"];
  if (!s.ctx.execute || !p || !move) {
    return {
      step: "reconcile",
      status: "dry-run",
      txs: [],
      lines: [
        "[dry run] reconcile: runReconcile over the proposal row against the testnet mirror; must close it executed, path direct, with the move's transaction",
      ],
    };
  }
  const store = memoryReconcileStore({
    id: p.id,
    pd: p.pd,
    accountId: p.accountId,
    fromNode: p.fromNode,
    toNode: p.toNode,
    state: "open",
    expiresAt: new Date(p.expiresAt),
    optHashInLedger: false,
  });
  let last = "";
  const closed = await pollMirror(s.ctx, async () => {
    const report = await runReconcile(
      { mirror: s.ctx.mirror.mirror, store, holderRef: accountIdHolderRef, actor: "e2e:reconcile" },
      { now: s.ctx.now() },
    );
    last = JSON.stringify({
      open: report.open,
      unexplained: report.unexplained,
      needsData: report.needsData,
      errors: report.errors,
    });
    return store.closes[0] ?? null;
  });
  if (!closed)
    throw new NotYetError(
      `the reconciler has not closed ${p.id} yet (${last})`,
      new Date(s.ctx.now().getTime() + 5 * 60_000),
    );
  const ex = closed.execution;
  const passed = closed.state === "executed" && ex?.path === "direct" && ex.txId === move.txId;
  st.reconcile = {
    state: closed.state,
    ...(ex ? { path: ex.path, tx: ex.txId } : {}),
    ...(closed.ledger ? { ledger: closed.ledger } : {}),
    ...(ex?.confirmedPd !== null && ex?.confirmedPd !== undefined ? { confirmedPd: ex.confirmedPd } : {}),
    passed,
    detail: passed
      ? `${p.id} closed executed, path direct, tx ${ex.txId}, confirmed in period ${ex.confirmedPd}`
      : `${p.id} closed ${closed.state}${ex ? ` (path ${ex.path}, tx ${ex.txId})` : ""}; expected executed, path direct, tx ${move.txId}`,
  };
  s.save();
  if (!passed) throw new StepFailed("reconcile", st.reconcile.detail, stepTxs(st, ["move"]));
  return reconcileReport(st);
}

// ── 6. payout trigger ───────────────────────────────────────────────────────

async function confirmed<T extends { state: string }>(
  c: RunContext,
  what: string,
  read: () => Promise<T>,
): Promise<T> {
  const r = await pollMirror(c.s.ctx, async () => {
    const v = await read();
    return v.state === "not-found" ? null : v;
  });
  if (!r)
    throw new NotYetError(`${what} is not on the mirror yet`, new Date(c.s.ctx.now().getTime() + 60_000));
  return r;
}

export async function triggerStep(c: RunContext): Promise<StepReport> {
  const { s } = c;
  const st = s.state;
  const holder = holderOf(c);
  if (!st.trigger) {
    const out = await sendOnce(s, {
      key: "trigger",
      build: async () => {
        const signed = await buildSignedPayoutTrigger(
          {
            account: holder,
            payer: st.funder,
            submitNodeAccountId: nodeFor(st, "trigger", c.nodes),
            validStart: validStart(s.ctx),
          },
          c.funderSigner,
        );
        const view = inspectPayoutTrigger(signed.bytes);
        if (view.payer !== st.funder || !view.signedBy(c.funderSigner.publicKey))
          throw new Error("payout trigger is not paid and signed by the agent");
        return Transaction.fromBytes(signed.bytes);
      },
      check: onlySigner(c.funderSigner.publicKey),
    });
    if (out.kind === "dry-run") {
      c.preview.triggerTx = out.summary.transactionId;
      return {
        step: "trigger",
        status: "dry-run",
        txs: [outcomeEvidence("trigger", out)],
        lines: [
          `[dry run] trigger: transfers ${JSON.stringify(out.summary.transfers)}, payer ${out.summary.payer}`,
        ],
      };
    }
    const step = out.step;
    if (step.precheck) {
      st.trigger = { state: "refused", passed: false, detail: `refused at precheck: ${step.status}` };
    } else {
      const r = await confirmed(c, `trigger ${step.txId}`, () =>
        confirmPayoutTrigger(s.ctx.mirror.mirror, step.txId, holder),
      );
      st.trigger =
        r.state === "confirmed"
          ? {
              state: r.state,
              rewardPaid: r.rewardPaid.toString(),
              chargedFee: r.chargedFee.toString(),
              consensusTimestamp: r.consensusTimestamp,
              passed: true,
              detail: `confirmed; staking reward paid to ${holder}: ${r.rewardPaid} tinybar (0 expected: the holder was staked today)`,
            }
          : {
              state: r.state,
              passed: false,
              detail:
                r.state === "failed" ? `ended ${r.result}` : r.state === "mismatch" ? r.reason : r.state,
            };
    }
    s.save();
  }
  const txs = stepTxs(st, ["trigger"]);
  if (!st.trigger.passed) throw new StepFailed("trigger", st.trigger.detail, txs);
  return {
    step: "trigger",
    status: "pass",
    txs,
    lines: [`trigger: ${st.trigger.detail}`],
    detail: { trigger: st.trigger },
  };
}

// ── 7a. allowance ───────────────────────────────────────────────────────────

export async function allowanceStep(c: RunContext): Promise<StepReport> {
  const { s } = c;
  const st = s.state;
  const holder = holderOf(c);
  const cap = BigInt(st.allowanceCapTinybar);
  if (!st.allowance) {
    const out = await sendOnce(s, {
      key: "approve",
      build: async () => {
        const f = frame(c, "approve", holder, APPROVE_MAX_FEE, `restaker:e2e:${st.runId}`);
        const tx = new AccountAllowanceApproveTransaction()
          .approveHbarAllowance(holder, st.funder, Hbar.fromTinybars(cap.toString()))
          .setTransactionId(
            TransactionId.withValidStart(AccountId.fromString(holder), Timestamp.fromDate(f.validStart)),
          )
          .setNodeAccountIds(f.nodeAccountIds.map((n) => AccountId.fromString(n)))
          .setMaxTransactionFee(Hbar.fromTinybars(f.maxFeeTinybar.toString()))
          .setTransactionValidDuration(120)
          .setTransactionMemo(f.memo ?? "")
          .freeze();
        // The wallet signs the approval (Section 3.2: one signature at onboarding).
        await tx.sign(c.holderKey);
        return tx;
      },
      check: onlySigner(c.holderKey.publicKey.toStringDer()),
    });
    if (out.kind === "dry-run") {
      c.preview.approveTx = out.summary.transactionId;
      return {
        step: "allowance",
        status: "dry-run",
        txs: [outcomeEvidence("approve", out)],
        lines: [
          `[dry run] allowance: ${holder} approves ${cap} tinybar to ${st.funder}, signed by the holder`,
        ],
      };
    }
    const txs = [txEvidence(out.step)];
    if (out.step.status !== "SUCCESS")
      throw new StepFailed("allowance", `approval ended ${out.step.status}`, txs);
    const a = await pollMirror(s.ctx, async () => {
      const r = await fetchCryptoAllowance(s.ctx.mirror.mirror, holder, st.funder);
      return r && r.granted === cap ? r : null;
    });
    if (!a)
      throw new NotYetError(
        "the allowance is not on the mirror yet",
        new Date(s.ctx.now().getTime() + 60_000),
      );
    st.allowance = { granted: a.granted.toString(), remaining: a.remaining.toString(), since: a.since };
    s.save();
  }
  return {
    step: "allowance",
    status: "pass",
    txs: stepTxs(st, ["approve"]),
    lines: [
      `allowance: ${holder} → ${st.funder} granted ${st.allowance.granted} tinybar (mirror since ${st.allowance.since})`,
    ],
    detail: { allowance: st.allowance },
  };
}

// ── 7b. assess ──────────────────────────────────────────────────────────────

export function assessmentOf(a: NonNullable<E2EState["assessment"]>): FeeAssessment {
  return {
    periodFrom: a.periodFrom,
    periodTo: a.periodTo,
    extra: BigInt(a.extra),
    forfeitNet: BigInt(a.forfeitNet),
    basis: BigInt(a.basis),
    fee: BigInt(a.fee),
    excluded: [],
  };
}

export async function assessStep(c: RunContext): Promise<StepReport> {
  const { s } = c;
  const st = s.state;
  const holder = holderOf(c);
  const p = st.proposal;
  let a = st.assessment;
  if (!a) {
    const pd = st.reconcile?.confirmedPd ?? currentPeriod(s.ctx);
    const fromNode = p?.fromNode ?? st.fromNode;
    const rateOld = rateLookup(st)(fromNode, pd - 1) ?? 0n;
    const rateNew = rateOld + NOMINAL_RATE_GAP;
    const stakeHbar = wholeHbar(BigInt(p?.stake ?? st.holderTinybar));
    const assessment = assessFee([{ period: pd, stakeHbar, rateNew, rateOld }], {
      ...DEFAULT_FEE_TERMS,
      firstPeriod: pd,
    });
    if (assessment.fee <= 0n)
      throw new StepFailed("assess", `the nominal fee is 0 (stake ${stakeHbar} HBAR is too small)`);
    a = {
      id: feeAssessmentId(holder, pd),
      pd,
      at: s.ctx.now().toISOString(),
      periodFrom: assessment.periodFrom,
      periodTo: assessment.periodTo,
      extra: assessment.extra.toString(),
      forfeitNet: assessment.forfeitNet.toString(),
      basis: assessment.basis.toString(),
      fee: assessment.fee.toString(),
      feeBps: DEFAULT_FEE_TERMS.feeBps.toString(),
      rateOld: rateOld.toString(),
      rateNew: rateNew.toString(),
      stakeHbar: stakeHbar.toString(),
      basisHashes: p ? [p.snapshotHash] : [],
      note: `nominal: one period (${pd}) at node ${fromNode}'s published rate ${rateOld} + ${NOMINAL_RATE_GAP} tinybar/HBAR; a same-day testnet move has no realised extra reward`,
    };
    st.assessment = a;
    s.save();
  }
  return {
    step: "assess",
    status: s.ctx.execute ? "pass" : "dry-run",
    txs: [],
    lines: [`assess: ${a.id} fee ${a.fee} tinybar on extra ${a.extra} (${a.note})`],
    detail: { assessment: a },
  };
}

// ── 7c. pull ────────────────────────────────────────────────────────────────

export async function pullStep(c: RunContext): Promise<StepReport> {
  const { s } = c;
  const st = s.state;
  const holder = holderOf(c);
  const a = st.assessment;
  if (!a) throw new Error("pull without an assessment");
  const fee = BigInt(a.fee);
  const memo = feeMemo(a.id);
  if (!st.pull) {
    if (!st.steps["pull"]) {
      // The spend-limit policy (task F5) over the allowance and balance the mirror shows now
      // (in a dry run: the cap about to be approved and the holder's initial balance).
      const remaining = s.ctx.execute
        ? ((await fetchCryptoAllowance(s.ctx.mirror.mirror, holder, st.funder))?.remaining ?? 0n)
        : BigInt(st.allowanceCapTinybar);
      const balance = s.ctx.execute
        ? (await readAccount(s, holder, "holder before pull")).balance.balance
        : BigInt(st.holderTinybar);
      const decision = pullLimit({
        assessed: fee,
        remainingAllowance: remaining,
        balance,
        now: Math.floor(s.ctx.now().getTime() / 1000),
      });
      if (decision.amount !== fee) {
        st.pull = {
          state: "refused",
          passed: false,
          detail: `pull of ${fee} refused by the spend limit (${decision.reasons.join(", ")}; may pull ${decision.amount})`,
        };
        s.save();
        throw new StepFailed("pull", st.pull.detail);
      }
    }
    const out = await sendOnce(s, {
      key: "pull",
      build: async () => {
        const signed = await buildSignedFeePull(
          {
            network: "testnet",
            holder,
            spender: st.funder,
            feeAccount: st.funder,
            amount: fee,
            assessmentId: a.id,
            submitNodeAccountId: nodeFor(st, "pull", c.nodes),
            validStart: validStart(s.ctx),
          },
          c.funderSigner,
        );
        const view = inspectFeeTransfer(signed.bytes);
        const debit = view.transfers.find((t) => t.account === holder);
        if (!debit?.approved || debit.amount !== -fee)
          throw new Error("the pull does not debit the holder through the allowance");
        return Transaction.fromBytes(signed.bytes);
      },
      check: onlySigner(c.funderSigner.publicKey),
    });
    if (out.kind === "dry-run") {
      c.preview.pullTx = out.summary.transactionId;
      return {
        step: "pull",
        status: "dry-run",
        txs: [outcomeEvidence("pull", out)],
        lines: [`[dry run] pull: ${fee} tinybar from ${holder} through the allowance, memo "${memo}"`],
      };
    }
    const step = out.step;
    if (step.precheck) {
      st.pull = { state: "refused", passed: false, detail: `pull refused at precheck: ${step.status}` };
    } else {
      const r = await confirmed(c, `pull ${step.txId}`, () =>
        confirmFeePull(s.ctx.mirror.mirror, step.txId, { holder, feeAccount: st.funder, memo, amount: fee }),
      );
      st.pull =
        r.state === "confirmed"
          ? {
              state: r.state,
              amount: r.amount.toString(),
              chargedFee: r.chargedFee.toString(),
              consensusTimestamp: r.consensusTimestamp,
              passed: true,
              detail: `confirmed: ${r.amount} tinybar from ${holder} to ${st.funder} through the allowance`,
            }
          : {
              state: r.state,
              passed: false,
              detail:
                r.state === "failed" ? `pull ended ${r.result}` : r.state === "mismatch" ? r.reason : r.state,
            };
    }
    s.save();
  }
  const txs = stepTxs(st, ["pull"]);
  if (!st.pull.passed) throw new StepFailed("pull", st.pull.detail, txs);
  return { step: "pull", status: "pass", txs, lines: [`pull: ${st.pull.detail}`], detail: { pull: st.pull } };
}

// ── 8a. topic ───────────────────────────────────────────────────────────────

export function topicMemo(runId: string): string {
  return `restaker:e2e:${runId}`;
}

export async function topicStep(c: RunContext): Promise<StepReport> {
  const { s } = c;
  const st = s.state;
  const lines: string[] = [];
  if (!st.topic && st.topicArg) {
    if (s.ctx.execute) {
      st.topic = st.topicArg;
      s.save();
    } else c.preview.topic = st.topicArg;
  }
  if (!st.topic && !c.preview.topic) {
    const out = await sendOnce(s, {
      key: "topic",
      build: async () => {
        const f = frame(c, "topic", st.funder, TOPIC_MAX_FEE, topicMemo(st.runId));
        const tx = new TopicCreateTransaction()
          .setSubmitKey(PublicKey.fromString(c.funderSigner.publicKey))
          .setTopicMemo(topicMemo(st.runId))
          .setTransactionId(
            TransactionId.withValidStart(AccountId.fromString(st.funder), Timestamp.fromDate(f.validStart)),
          )
          .setNodeAccountIds(f.nodeAccountIds.map((n) => AccountId.fromString(n)))
          .setMaxTransactionFee(Hbar.fromTinybars(f.maxFeeTinybar.toString()))
          .setTransactionValidDuration(120)
          .freeze();
        await tx.sign(c.funderSigner.key);
        return tx;
      },
      check: onlySigner(c.funderSigner.publicKey),
    });
    if (out.kind === "dry-run") {
      c.preview.topic = PREVIEW_TOPIC;
      return {
        step: "topic",
        status: "dry-run",
        txs: [outcomeEvidence("topic", out)],
        lines: [`[dry run] topic: create "${topicMemo(st.runId)}", submit key = funder, no admin key`],
      };
    }
    const entity = out.record?.entity_id;
    if (!succeeded(out.step) || !entity)
      throw new StepFailed("topic", `topic create ended ${out.step.status}`, [txEvidence(out.step)]);
    st.topic = entity;
    s.save();
  }
  const topic = st.topic ?? c.preview.topic ?? PREVIEW_TOPIC;
  if (!s.ctx.execute) {
    return { step: "topic", status: "dry-run", txs: [], lines: [`[dry run] topic: messages go to ${topic}`] };
  }
  // The created topic must be ours alone: no admin key, our submit key, our memo (Phase 1 check).
  const check = await pollMirror(s.ctx, async () => {
    try {
      return await checkLedgerTopic(
        s.ctx.mirror.mirror,
        topic,
        c.funderSigner.publicKey,
        topicMemo(st.runId),
      );
    } catch (err) {
      if (isNotFound(err)) return null;
      throw err;
    }
  });
  if (!check)
    throw new NotYetError(
      `topic ${topic} is not on the mirror yet`,
      new Date(s.ctx.now().getTime() + 60_000),
    );
  const txs = stepTxs(st, ["topic"]);
  if (st.topicArg) {
    // A given topic keeps its own memo; only the submit key must be the funder's.
    const keyProblems = check.problems.filter((p) => p.includes("submit key"));
    if (keyProblems.length > 0)
      throw new StepFailed("topic", `topic ${topic}: ${keyProblems.join("; ")}`, txs);
    for (const p of check.problems) lines.push(`note: topic ${topic} ${p}`);
  } else if (!check.ok) throw new StepFailed("topic", `topic ${topic}: ${check.problems.join("; ")}`, txs);
  lines.push(`topic ${topic}${st.topicArg ? " (given)" : " created"}: submit key is the funder's`);
  return { step: "topic", status: "pass", txs, lines, detail: { topic, problems: check.problems } };
}

// ── 8b. HCS messages ────────────────────────────────────────────────────────

/** The run's ledger messages, built by core from the state (and dry-run stand-ins). */
export function ledgerMessages(c: RunContext): Record<LedgerType, LedgerMessage> {
  const { s } = c;
  const st = s.state;
  const now = s.ctx.now();
  const holder = holderOf(c);
  const p = st.proposal;
  const a = st.assessment;
  if (!p || !a) throw new Error("the ledger messages need the proposal and the assessment");
  const at = (key: string) => {
    const ts = st.steps[key]?.consensusTimestamp;
    return ts
      ? { pd: periodOf(mirrorTimestampSeconds(ts)), at: consensusDate(ts) }
      : { pd: currentPeriod(s.ctx), at: now };
  };
  const txOf = (key: string, preview: string | undefined) =>
    st.steps[key]?.txId ?? preview ?? "0.0.0-0-000000000";
  const move = at("move");
  const trigger = at("trigger");
  const approve = at("approve");
  const pull = at("pull");
  return {
    move_executed: moveExecutedLedgerMessage(
      { holder, from: p.fromNode, to: p.toNode, tx: txOf("move", c.preview.moveTx), dec: p.id },
      st.reconcile?.confirmedPd ?? move.pd,
      move.at,
    ),
    payout_trigger: payoutTriggerLedgerMessage(
      holder,
      txOf("trigger", c.preview.triggerTx),
      PAYOUT_REASON,
      trigger.pd,
      trigger.at,
    ),
    allowance: allowanceLedgerMessage(
      holder,
      BigInt(st.allowance?.granted ?? st.allowanceCapTinybar),
      "granted",
      txOf("approve", c.preview.approveTx),
      approve.pd,
      approve.at,
    ),
    fee_assessed: feeAssessedLedgerMessage(
      holder,
      assessmentOf(a),
      a.basisHashes,
      a.pd,
      new Date(a.at),
      BigInt(a.feeBps),
    ),
    fee_collected: feeCollectedLedgerMessage(
      holder,
      BigInt(st.pull?.amount ?? a.fee),
      txOf("pull", c.preview.pullTx),
      a.id,
      pull.pd,
      pull.at,
    ),
  };
}

export async function hcsStep(c: RunContext): Promise<StepReport> {
  const { s } = c;
  const st = s.state;
  const topic = st.topic ?? c.preview.topic ?? PREVIEW_TOPIC;
  const lines: string[] = [];
  const messages = ledgerMessages(c);
  // move_executed is the reconciler's own payload; core's builder must give the same line.
  const fromReconciler = st.reconcile?.ledger?.payload;
  const built = encodeLedgerMessage(messages.move_executed);
  if (fromReconciler !== undefined && fromReconciler !== built)
    throw new StepFailed(
      "hcs",
      `the reconciler's move_executed differs from core's builder:\n${fromReconciler}\n${built}`,
    );
  for (const type of LEDGER_TYPES) {
    if (!st.ledger[type]) {
      const payload =
        type === "move_executed" && fromReconciler !== undefined
          ? fromReconciler
          : encodeLedgerMessage(messages[type]);
      st.ledger[type] = { msgId: messages[type].id, payload };
      s.save();
    }
  }
  const txs: TxEvidence[] = [];
  const results: Record<string, unknown> = {};
  for (const type of LEDGER_TYPES) {
    const entry = st.ledger[type];
    if (!entry) throw new Error(`no ${type} payload`);
    const key = `hcs:${type}`;
    if (entry.confirmation?.state === "confirmed") {
      const step = st.steps[key];
      if (step) txs.push(txEvidence(step));
      results[type] = entry;
      continue;
    }
    const out = await sendOnce(s, {
      key,
      build: async () => {
        const signed = await buildSignedLedgerMessage(
          {
            topicId: topic,
            payer: st.funder,
            submitNodeAccountId: nodeFor(st, key, c.nodes),
            validStart: validStart(s.ctx),
            message: entry.payload,
          },
          c.funderSigner,
        );
        const view = inspectLedgerMessage(signed.bytes);
        if (view.message !== entry.payload || view.topicId !== topic)
          throw new Error(`${key}: bytes do not carry the payload`);
        return Transaction.fromBytes(signed.bytes);
      },
      check: onlySigner(c.funderSigner.publicKey),
    });
    txs.push(outcomeEvidence(key, out));
    if (out.kind === "dry-run") {
      lines.push(`[dry run] ${key}: ${entry.payload}`);
      continue;
    }
    if (out.step.status !== "SUCCESS") throw new StepFailed("hcs", `${key} ended ${out.step.status}`, txs);
    const step = out.step;
    const r = await confirmed(c, `${key} ${step.txId}`, () =>
      confirmLedgerMessage(s.ctx.mirror.mirror, step.txId, topic, entry.payload),
    );
    entry.confirmation =
      r.state === "confirmed"
        ? {
            state: r.state,
            topicSeq: r.topicSeq.toString(),
            runningHash: r.runningHash,
            consensusTimestamp: r.consensusTimestamp,
          }
        : {
            state: r.state,
            detail: r.state === "failed" ? r.result : r.state === "mismatch" ? r.reason : r.state,
          };
    s.save();
    if (r.state !== "confirmed")
      throw new StepFailed("hcs", `${key}: ${entry.confirmation.detail ?? r.state}`, txs);
    lines.push(`${key}: topic ${topic} seq ${r.topicSeq}, stored bytes equal the payload`);
    results[type] = entry;
  }
  return {
    step: "hcs",
    status: s.ctx.execute ? "pass" : "dry-run",
    txs,
    lines,
    detail: {
      topic,
      messages: s.ctx.execute ? results : Object.fromEntries(LEDGER_TYPES.map((t) => [t, st.ledger[t]])),
    },
  };
}

export const STEPS: Record<StepName, (c: RunContext) => Promise<StepReport>> = {
  setup: setupStep,
  propose: proposeStep,
  move: moveStep,
  reconcile: reconcileStep,
  trigger: triggerStep,
  allowance: allowanceStep,
  assess: assessStep,
  pull: pullStep,
  topic: topicStep,
  hcs: hcsStep,
};
