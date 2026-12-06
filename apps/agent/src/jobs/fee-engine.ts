import type {
  Account,
  AllocatorParams,
  Dec,
  FeeAssessment,
  FeePeriod,
  FeeTerms,
  NodeState,
  Period,
  PullLimitReason,
  Snapshot,
} from "@restaker/core";
import {
  assessFee,
  BalancesPageSchema,
  decideTier,
  DEFAULT_FEE_TERMS,
  DEFAULT_PROJECTION_TERMS,
  encodeLedgerMessage,
  feeAssessedLedgerMessage,
  feeCollectedLedgerMessage,
  merkleRoot,
  mirrorTimestampSeconds,
  moveEconomics,
  PAID_TIER_FLOOR_USD,
  parseMirrorJson,
  periodDate,
  periodOf,
  periodStartSeconds,
  PULL_WINDOW_DAYS,
  pullLimit,
  WF_V1_PARAMS,
  wholeHbar,
} from "@restaker/core";
import type {
  Db,
  FeeAssessmentRow,
  FeeClientRow,
  FeeCollectionRow,
  FeeMove,
  FeePullRow,
  LedgerRow,
  MarkPullResult,
  OpenInvoiceRow,
  PendingFeePull,
  PullFee,
  RecordAssessmentResult,
  RecordInvoiceResult,
  RecordPullResult,
} from "@restaker/db";
import {
  assertEnabled,
  dropFeePull,
  feeAssessmentForMonth,
  feeClients,
  getFeeCollection,
  KillSwitchError,
  lastFeePullAt,
  markFeePullConfirmed,
  markFeePullFailed,
  openFeeInvoices,
  pendingFeePulls,
  recordFeeAssessment,
  recordFeeInvoicePayment,
  recordFeePull,
} from "@restaker/db";
import type {
  CryptoAllowance,
  FeeInvoicePayment,
  FeePullConfirmation,
  FeePullNetwork,
  FeeTransferExpectation,
  LedgerSigner,
  Mirror,
} from "@restaker/hedera";
import { buildSignedFeePull, FEE_PULL_VALID_DURATION_S, feeMemo, fetchAccount } from "@restaker/hedera";
import type { FileArchive } from "../archive/file-archive.ts";
import { previousMonthEnd } from "./payout-keeper.ts";
import type { HolderRef } from "./reconcile.ts";
import { loadArchivedSnapshot } from "./report.ts";

/**
 * Fee engine (build plan Section 3.2, Phase 2 task F; jobs `assess-fees` and `collect-fees` on the
 * 1st of the month). One run, for the previous calendar month:
 *
 * 1. Settle earlier pulls from the mirror (testnet): SUCCESS → `fee_collected` + `hedera_fee` cost;
 *    failed → result kept, cost booked; never reached consensus → dropped. Paid Ledger invoices are
 *    found by memo and recorded with their `fee_collected`.
 * 2. Assess every paid client: Σ over the month's rewarded periods p (inside the 12-month horizon that
 *    starts the day after the move) of whole-HBAR stake at the start of p (mirror balance history) ×
 *    (published rate of the new node − of the old node, 0 for a removed node) from Restaker's own
 *    archived snapshot p + 1; the first assessment nets the forfeited move day. Stored with the
 *    archive digests it used, and `fee_assessed` is queued in the same transaction. Idempotent per
 *    (holder, month).
 * 3. Collect (testnet only): kill switch, allowance and balance pre-check, the spend limit (core
 *    pullLimit, re-checked by the store), then a KMS-signed approved transfer. Ledger holders get an
 *    invoice instead.
 *
 * MAINNET IS SHADOW MODE until the Phase 4 legal gate: assessments are computed, stored and published,
 * the pre-check is read and reported, and nothing is ever signed or sent. This is decided here from the
 * network, not from a flag, and the pull builder in @restaker/hedera refuses mainnet as well.
 */

// ── Ports ──────────────────────────────────────────────────────────────────

export interface FeeEngineStore {
  clients(): Promise<FeeClientRow[]>;
  recordAssessment(
    row: FeeAssessmentRow,
    ledger: LedgerRow,
    month: { from: Period; to: Period },
  ): Promise<RecordAssessmentResult>;
  assessmentForMonth(
    accountId: string,
    month: { from: Period; to: Period },
  ): Promise<FeeAssessmentRow | undefined>;
  collection(assessmentId: string): Promise<FeeCollectionRow | undefined>;
  lastPullAt(accountId: string): Promise<number | undefined>;
  /** Throws KillSwitchError when the operator switched fee pulls off. */
  assertPullsEnabled(): Promise<void>;
  recordPull(row: FeePullRow, windowDays: number): Promise<RecordPullResult>;
  pendingPulls(limit: number): Promise<PendingFeePull[]>;
  markPullConfirmed(txId: string, amount: bigint, fee: PullFee, ledger: LedgerRow): Promise<MarkPullResult>;
  markPullFailed(txId: string, result: string, fee: PullFee): Promise<boolean>;
  dropPull(txId: string): Promise<boolean>;
  openInvoices(): Promise<OpenInvoiceRow[]>;
  recordInvoicePayment(
    payment: { assessmentId: string; txId: string; amount: bigint },
    ledger: LedgerRow,
  ): Promise<RecordInvoiceResult>;
}

export function dbFeeEngineStore(db: Db): FeeEngineStore {
  return {
    clients: () => feeClients(db),
    recordAssessment: (row, ledger, month) => recordFeeAssessment(db, row, ledger, month),
    assessmentForMonth: (id, month) => feeAssessmentForMonth(db, id, month),
    collection: (id) => getFeeCollection(db, id),
    lastPullAt: (id) => lastFeePullAt(db, id),
    assertPullsEnabled: () => assertEnabled(db, "fee_pulls"),
    recordPull: (row, windowDays) => recordFeePull(db, row, windowDays),
    pendingPulls: (limit) => pendingFeePulls(db, limit),
    markPullConfirmed: (txId, amount, fee, ledger) => markFeePullConfirmed(db, txId, amount, fee, ledger),
    markPullFailed: (txId, result, fee) => markFeePullFailed(db, txId, result, fee),
    dropPull: (txId) => dropFeePull(db, txId),
    openInvoices: () => openFeeInvoices(db),
    recordInvoicePayment: (payment, ledger) => recordFeeInvoicePayment(db, payment, ledger),
  };
}

/** One archived snapshot used as fee basis: its archive digest and the published node rates. */
export interface BasisSnapshot {
  period: Period;
  /** The archive manifest digest (the `snapshot` ledger message's `sha`). */
  digest: string;
  snapshot: Pick<Snapshot, "period" | "nodes">;
}
/** Restaker's archived snapshot opening `period`, or undefined if it is not archived. */
export type SnapshotSource = (
  period: Period,
) => BasisSnapshot | undefined | Promise<BasisSnapshot | undefined>;

/** Reads the local archive; refuses a period whose files fail their hashes. */
export function archiveSnapshotSource(archive: FileArchive): SnapshotSource {
  return (period) => {
    if (!archive.has(period)) return undefined;
    const problems = archive.verify(period);
    if (problems.length > 0)
      throw new Error(`archive period ${period} fails integrity: ${problems.join("; ")}`);
    const snapshot = loadArchivedSnapshot(archive, period);
    return { period, digest: archive.manifest(period).sha256, snapshot };
  };
}

/** The account's balance (tinybar) at 00:00 UTC of `period`, from mirror balance history. */
export type BalanceSource = (accountId: string, period: Period) => Promise<bigint | undefined>;

export function balanceAtPath(accountId: string, period: Period): string {
  if (!/^\d+\.\d+\.\d+$/.test(accountId)) throw new Error(`account ID must be in 0.0.x form: ${accountId}`);
  return `/api/v1/balances?account.id=${accountId}&timestamp=lte:${periodStartSeconds(period)}.000000000`;
}

export function mirrorBalanceSource(mirror: Mirror): BalanceSource {
  return async (accountId, period) => {
    const page = BalancesPageSchema.parse(
      parseMirrorJson((await mirror.get(balanceAtPath(accountId, period))).text),
    );
    if (page.timestamp !== null && mirrorTimestampSeconds(page.timestamp) > periodStartSeconds(period))
      throw new Error(`mirror balance for ${accountId} is from after the start of period ${period}`);
    return page.balances.find((b) => b.account === accountId)?.balance;
  };
}

export const mirrorAccountSource =
  (mirror: Mirror) =>
  async (id: string): Promise<Account> =>
    (await fetchAccount(mirror, id)).account;

export interface FeeCollectDeps {
  /** The agent's KMS key (the allowance spender's key). */
  signer: LedgerSigner;
  submitNodeAccountId: string;
  /** Sends signed bytes (sdkSender for the same network). A throw leaves the pull to the expiry rule. */
  send: (bytes: Uint8Array) => Promise<void>;
  /** confirmFeePull bound to the mirror. */
  confirm: (
    txId: string,
    expect: FeeTransferExpectation & { amount: bigint },
  ) => Promise<FeePullConfirmation>;
  /** findFeeInvoicePayment bound to the mirror; without it Ledger invoices are not looked for. */
  invoicePayment?: (
    expect: FeeTransferExpectation,
    fromSeconds: number,
  ) => Promise<FeeInvoicePayment | undefined>;
}

export interface FeeEngineDeps {
  store: FeeEngineStore;
  snapshots: SnapshotSource;
  balanceAt: BalanceSource;
  /** Latest mirror state of one account. */
  account: (id: string) => Promise<Account>;
  /** fetchCryptoAllowance bound to the mirror. */
  allowance: (owner: string, spender: string) => Promise<CryptoAllowance | undefined>;
  holderRef: HolderRef;
  /** The agent account: allowance spender, payer and only signer of every pull. */
  agent: string;
  /** Receives fees. Default: the agent account. */
  feeAccount?: string;
  /** Needed on testnet unless dryRun; never used on mainnet. */
  collect?: FeeCollectDeps;
  /** Re-check the $5 floor on the published decision at this HBAR price; off when absent. */
  floor?: { usdPerHbar: Dec; floorUsd?: Dec };
  terms?: Readonly<Omit<FeeTerms, "firstPeriod">>;
  params?: AllocatorParams;
  sleep?: (ms: number) => Promise<void>;
}

export interface FeeEngineOptions {
  now: Date;
  network: "mainnet" | "testnet";
  /** Reads only: computes and reports, writes nothing, signs nothing, sends nothing. */
  dryRun?: boolean;
  /** Wait this long after sending, then confirm this run's pulls. Default: the next run confirms. */
  confirmAfterMs?: number;
}

// ── Report ─────────────────────────────────────────────────────────────────

export type FeeSkipReason =
  | "agent-account"
  | "no-move"
  | "move-after-month"
  | "horizon-ended"
  | "below-floor"
  | "account-unavailable"
  | "account-deleted"
  | "declines-reward"
  | "moved-away"
  | "basis-missing"
  | "balance-missing"
  | "holder-ref";

export interface AssessedEntry {
  accountId: string;
  /** The ledger name (account ID or salted hash). */
  holder: string;
  assessmentId: string;
  pdFrom: Period;
  pdTo: Period;
  periods: number;
  extra: bigint;
  forfeitNet: bigint;
  fee: bigint;
  /** Archive digests the assessment rests on, in period order (stored in full). */
  basisHashes: string[];
  /** The `fee_assessed.basis` value: the Merkle root over basisHashes (see basisRoot). */
  basisRoot: string;
  stored: RecordAssessmentResult | "dry-run";
}

export type CollectSkip =
  | PullLimitReason
  | "zero-fee"
  | "already-collected"
  | "no-allowance"
  | "kill-switch"
  | "ledger-invoice"
  | Exclude<RecordPullResult, "recorded">;

export interface FeeEngineReport {
  period: Period;
  network: "mainnet" | "testnet";
  /** shadow: mainnet before the legal gate, nothing is signed or sent. */
  mode: "shadow" | "live";
  shadowNote?: string;
  dryRun: boolean;
  /** The assessed calendar month, YYYY-MM, and its periods. */
  month: string;
  monthFrom: Period;
  monthTo: Period;
  assessed: AssessedEntry[];
  skipped: { accountId: string; reason: FeeSkipReason; detail?: string }[];
  /** Pulls signed, recorded and sent this run. */
  pulled: {
    accountId: string;
    assessmentId: string;
    txId: string;
    amount: bigint;
    limitedBy: PullLimitReason[];
  }[];
  /** Shadow or dry run: what the pre-check and spend limit would allow. Nothing was signed. */
  wouldPull: {
    accountId: string;
    assessmentId: string;
    amount: bigint;
    remainingAllowance: bigint;
    limitedBy: PullLimitReason[];
    nextPullAt?: number;
  }[];
  /** No pull this run, and why. */
  notPulled: { accountId: string; assessmentId: string; reason: CollectSkip; detail?: string }[];
  /** Ledger holders: an invoice for the assessed fee is due (built on request by the API). */
  invoicesDue: { accountId: string; assessmentId: string; fee: bigint }[];
  invoicesPaid: { accountId: string; assessmentId: string; txId: string; amount: bigint }[];
  confirmed: { accountId: string; txId: string; amount: bigint; chargedFee: bigint }[];
  failed: { accountId: string; txId: string; result: string; chargedFee: bigint }[];
  dropped: string[];
  waiting: string[];
  /** Set when the fee_pulls kill switch stopped pulls this run. */
  killSwitch?: string;
  problems: { accountId?: string; txId?: string; detail: string }[];
}

export const SHADOW_NOTE =
  "mainnet runs in shadow mode until the Phase 4 legal gate: assessments are published, no fee is pulled";
/** Mirror ingest lag allowance before an unseen pull is declared dead. */
export const PULL_EXPIRY_GRACE_S = 300;
const START_SKEW_MS = 5_000;
const CONFIRM_LIMIT = 500;

const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** The calendar month before the one containing `period`: its first and last period and YYYY-MM. */
export function previousMonth(period: Period): { from: Period; to: Period; label: string } {
  const to = previousMonthEnd(period);
  return { from: previousMonthEnd(to) + 1, to, label: periodDate(to).slice(0, 7) };
}

/**
 * The `fee_assessed.basis` value. The message has room for at most 10 hashes and a month uses up to
 * 32 snapshots, so it carries one: the Merkle root (ledger/merkle.ts definition) over the archive
 * digests in period order. A single digest is its own root. Every digest is also published daily in
 * the `snapshot` messages, so anyone can rebuild the root from the topic.
 */
export async function basisRoot(digests: readonly string[]): Promise<string> {
  return merkleRoot(digests);
}

// ── Assessment ─────────────────────────────────────────────────────────────

interface Computed {
  assessment: FeeAssessment;
  basisHashes: string[];
  /** Snapshot periods the basis covers, contiguous and inclusive (published as basisFrom/basisTo). */
  basisRange: { from: Period; to: Period };
}

type Outcome<T> = { ok: true; value: T } | { ok: false; reason: FeeSkipReason; detail?: string };

const rateOf = (nodes: readonly NodeState[], nodeId: number | null): bigint =>
  nodeId === null ? 0n : (nodes.find((n) => n.nodeId === nodeId)?.rewardRateStart ?? 0n);

async function computeAssessment(
  deps: FeeEngineDeps,
  accountId: string,
  move: FeeMove,
  month: { from: Period; to: Period },
  snapshotCache: Map<Period, BasisSnapshot | undefined>,
): Promise<Outcome<Computed>> {
  const terms = deps.terms ?? DEFAULT_FEE_TERMS;
  const first = move.confirmedPd + 1;
  if (first > month.to) return { ok: false, reason: "move-after-month" };
  const from = Math.max(month.from, first);
  const to = Math.min(month.to, first + terms.horizonDays - 1);
  if (from > to) return { ok: false, reason: "horizon-ended" };
  // The first assessment of a move is the one whose month holds its first rewarded period.
  const netForfeit = first >= month.from;

  const snap = async (p: Period) => {
    if (!snapshotCache.has(p)) {
      const s = await deps.snapshots(p);
      if (s && (s.period !== p || s.snapshot.period !== p))
        throw new Error(`archive returned period ${s.snapshot.period} for ${p}`);
      snapshotCache.set(p, s);
    }
    return snapshotCache.get(p);
  };
  // The rate a node paid for period p is published in the snapshot of p + 1.
  const snapPeriods = [...(netForfeit ? [move.confirmedPd + 1] : []), ...range(from + 1, to + 1)];
  const snaps = new Map<Period, BasisSnapshot>();
  const missing: Period[] = [];
  for (const p of snapPeriods) {
    const s = await snap(p);
    if (s) snaps.set(p, s);
    else missing.push(p);
  }
  if (missing.length > 0)
    return { ok: false, reason: "basis-missing", detail: `snapshots ${missing.join(",")}` };

  const balancePeriods = [...(netForfeit ? [move.confirmedPd] : []), ...range(from, to)];
  const balances = new Map<Period, bigint>();
  const noBalance: Period[] = [];
  for (const p of balancePeriods) {
    const b = await deps.balanceAt(accountId, p);
    if (b === undefined) noBalance.push(p);
    else balances.set(p, b);
  }
  if (noBalance.length > 0)
    return { ok: false, reason: "balance-missing", detail: `periods ${noBalance.join(",")}` };

  const nodesFor = (p: Period) => (snaps.get(p + 1) as BasisSnapshot).snapshot.nodes;
  const periods: FeePeriod[] = range(from, to).map((p) => ({
    period: p,
    stakeHbar: wholeHbar(balances.get(p) as bigint),
    rateNew: rateOf(nodesFor(p), move.toNode),
    rateOld: rateOf(nodesFor(p), move.fromNode),
  }));
  const forfeit = netForfeit
    ? moveEconomics(
        balances.get(move.confirmedPd) as bigint,
        rateOf(nodesFor(move.confirmedPd), move.fromNode),
        rateOf(nodesFor(move.confirmedPd), move.toNode),
        deps.params ?? WF_V1_PARAMS,
      ).forfeit
    : 0n;
  const assessment = assessFee(periods, { ...terms, firstPeriod: first }, forfeit);
  const basisPeriods = [...snaps.keys()].sort((a, b) => a - b);
  const basisRange = { from: basisPeriods[0] as Period, to: basisPeriods.at(-1) as Period };
  if (basisRange.to - basisRange.from + 1 !== basisPeriods.length) {
    throw new Error(`basis periods are not contiguous: ${basisPeriods.join(",")}`);
  }
  const basisHashes = basisPeriods.map((p) => (snaps.get(p) as BasisSnapshot).digest);
  return { ok: true, value: { assessment, basisHashes, basisRange } };
}

function range(from: number, to: number): number[] {
  const out: number[] = [];
  for (let p = from; p <= to; p++) out.push(p);
  return out;
}

// ── Collection ─────────────────────────────────────────────────────────────

async function confirmPulls(
  deps: FeeEngineDeps,
  collect: FeeCollectDeps,
  report: FeeEngineReport,
  now: Date,
  only?: ReadonlySet<string>,
): Promise<void> {
  const feeAccount = deps.feeAccount ?? deps.agent;
  const rows = (await deps.store.pendingPulls(CONFIRM_LIMIT)).filter((r) => !only || only.has(r.txId));
  for (const row of rows) {
    const expect = { holder: row.accountId, feeAccount, memo: feeMemo(row.assessmentId), amount: row.amount };
    let c: FeePullConfirmation;
    try {
      c = await collect.confirm(row.txId, expect);
    } catch (err) {
      report.problems.push({ accountId: row.accountId, txId: row.txId, detail: `mirror: ${errorText(err)}` });
      continue;
    }
    if (c.state === "not-found") {
      const validStart = Number(row.txId.split("-")[1]);
      const dead = now.getTime() / 1000 > validStart + FEE_PULL_VALID_DURATION_S + PULL_EXPIRY_GRACE_S;
      if (dead && (await deps.store.dropPull(row.txId))) report.dropped.push(row.txId);
      else report.waiting.push(row.txId);
      continue;
    }
    if (c.state === "mismatch") {
      report.problems.push({ accountId: row.accountId, txId: row.txId, detail: `mismatch: ${c.reason}` });
      continue;
    }
    const fee = { amount: c.chargedFee, pd: periodOf(mirrorTimestampSeconds(c.consensusTimestamp)) };
    if (c.state === "failed") {
      if (await deps.store.markPullFailed(row.txId, c.result, fee))
        report.failed.push({
          accountId: row.accountId,
          txId: row.txId,
          result: c.result,
          chargedFee: c.chargedFee,
        });
      continue;
    }
    try {
      const holder = await deps.holderRef(row.accountId, row.optHashInLedger);
      const msg = feeCollectedLedgerMessage(holder, c.amount, row.txId, row.assessmentId, fee.pd, now);
      const r = await deps.store.markPullConfirmed(row.txId, c.amount, fee, {
        msgId: msg.id,
        payload: encodeLedgerMessage(msg),
      });
      if (r === "marked")
        report.confirmed.push({
          accountId: row.accountId,
          txId: row.txId,
          amount: c.amount,
          chargedFee: c.chargedFee,
        });
      else report.problems.push({ accountId: row.accountId, txId: row.txId, detail: `confirm: ${r}` });
    } catch (err) {
      report.problems.push({
        accountId: row.accountId,
        txId: row.txId,
        detail: `confirm: ${errorText(err)}`,
      });
    }
  }
}

async function settleInvoices(
  deps: FeeEngineDeps,
  find: NonNullable<FeeCollectDeps["invoicePayment"]>,
  report: FeeEngineReport,
  now: Date,
): Promise<void> {
  const feeAccount = deps.feeAccount ?? deps.agent;
  for (const inv of await deps.store.openInvoices()) {
    try {
      const expect = { holder: inv.accountId, feeAccount, memo: feeMemo(inv.assessmentId) };
      const paid = await find(expect, periodStartSeconds(inv.pdTo + 1));
      if (!paid) continue;
      if (paid.amount > inv.fee) {
        report.problems.push({
          accountId: inv.accountId,
          txId: paid.txId,
          detail: `invoice paid ${paid.amount}, above the assessed ${inv.fee}: refund by hand`,
        });
        continue;
      }
      const holder = await deps.holderRef(inv.accountId, inv.optHashInLedger);
      const pd = periodOf(mirrorTimestampSeconds(paid.consensusTimestamp));
      const msg = feeCollectedLedgerMessage(holder, paid.amount, paid.txId, inv.assessmentId, pd, now);
      const r = await deps.store.recordInvoicePayment(
        { assessmentId: inv.assessmentId, txId: paid.txId, amount: paid.amount },
        { msgId: msg.id, payload: encodeLedgerMessage(msg) },
      );
      if (r === "recorded")
        report.invoicesPaid.push({
          accountId: inv.accountId,
          assessmentId: inv.assessmentId,
          txId: paid.txId,
          amount: paid.amount,
        });
      else report.problems.push({ accountId: inv.accountId, txId: paid.txId, detail: `invoice: ${r}` });
    } catch (err) {
      report.problems.push({ accountId: inv.accountId, detail: `invoice: ${errorText(err)}` });
    }
  }
}

interface PullPlan {
  accountId: string;
  assessmentId: string;
  fee: bigint;
  balance: bigint;
}

/**
 * The spend-limit path, the only way to a pull: pre-check (collection, allowance, balance, window) →
 * core pullLimit → (live only) kill switch → sign → record (store re-checks) → send.
 */
async function collectOne(
  deps: FeeEngineDeps,
  report: FeeEngineReport,
  plan: PullPlan,
  live: { network: FeePullNetwork; collect: FeeCollectDeps; index: number } | undefined,
  now: Date,
): Promise<void> {
  const { accountId, assessmentId, fee } = plan;
  const skip = (reason: CollectSkip, detail?: string): void => {
    report.notPulled.push({ accountId, assessmentId, reason, ...(detail ? { detail } : {}) });
  };
  if (fee <= 0n) return skip("zero-fee");
  const existing = await deps.store.collection(assessmentId);
  if (existing) return skip("already-collected", `${existing.txId} ${existing.result}`);
  const allowance = await deps.allowance(accountId, deps.agent);
  const lastPullAt = await deps.store.lastPullAt(accountId);
  const decision = pullLimit({
    assessed: fee,
    remainingAllowance: allowance?.remaining ?? 0n,
    balance: plan.balance,
    ...(lastPullAt === undefined ? {} : { lastPullAt }),
    now: Math.floor(now.getTime() / 1000),
  });
  if (!live) {
    report.wouldPull.push({
      accountId,
      assessmentId,
      amount: decision.amount,
      remainingAllowance: allowance?.remaining ?? 0n,
      limitedBy: decision.reasons,
      ...(decision.nextPullAt === undefined ? {} : { nextPullAt: decision.nextPullAt }),
    });
    return;
  }
  if (decision.amount <= 0n) {
    const reason: CollectSkip =
      allowance === undefined ? "no-allowance" : (decision.reasons[0] ?? "zero-fee");
    return skip(reason, decision.reasons.join(","));
  }
  if (decision.amount > fee) throw new Error(`spend limit breached for ${assessmentId}`); // unreachable
  try {
    await deps.store.assertPullsEnabled();
  } catch (err) {
    if (!(err instanceof KillSwitchError)) throw err;
    report.killSwitch = err.message;
    return skip("kill-switch", err.message);
  }
  const signed = await buildSignedFeePull(
    {
      network: live.network,
      holder: accountId,
      spender: deps.agent,
      feeAccount: deps.feeAccount ?? deps.agent,
      amount: decision.amount,
      assessmentId,
      submitNodeAccountId: live.collect.submitNodeAccountId,
      validStart: new Date(now.getTime() - START_SKEW_MS + live.index),
    },
    live.collect.signer,
  );
  const recorded = await deps.store.recordPull(
    { assessmentId, accountId, txId: signed.transactionId, amount: signed.amount },
    PULL_WINDOW_DAYS,
  );
  if (recorded !== "recorded") return skip(recorded);
  report.pulled.push({
    accountId,
    assessmentId,
    txId: signed.transactionId,
    amount: signed.amount,
    limitedBy: decision.reasons,
  });
  try {
    await live.collect.send(signed.bytes);
  } catch (err) {
    report.problems.push({
      accountId,
      txId: signed.transactionId,
      detail: `send failed (dropped after expiry if unseen): ${errorText(err)}`,
    });
  }
}

// ── Run ────────────────────────────────────────────────────────────────────

export async function runFeeEngine(deps: FeeEngineDeps, opts: FeeEngineOptions): Promise<FeeEngineReport> {
  const { now, network } = opts;
  if (network !== "mainnet" && network !== "testnet") throw new Error(`unknown network: ${String(network)}`);
  const period = periodOf(Math.floor(now.getTime() / 1000));
  const month = previousMonth(period);
  const dryRun = opts.dryRun ?? false;
  // Forced: mainnet never pulls, whatever the caller passes.
  const shadow = network === "mainnet";
  const collect = shadow || dryRun ? undefined : deps.collect;
  if (!shadow && !dryRun && !collect)
    throw new Error("a testnet run needs the collect dependencies (or dryRun)");
  const report: FeeEngineReport = {
    period,
    network,
    mode: shadow ? "shadow" : "live",
    ...(shadow ? { shadowNote: SHADOW_NOTE } : {}),
    dryRun,
    month: month.label,
    monthFrom: month.from,
    monthTo: month.to,
    assessed: [],
    skipped: [],
    pulled: [],
    wouldPull: [],
    notPulled: [],
    invoicesDue: [],
    invoicesPaid: [],
    confirmed: [],
    failed: [],
    dropped: [],
    waiting: [],
    problems: [],
  };

  // 1. Settle what earlier runs started.
  if (collect) {
    await confirmPulls(deps, collect, report, now);
    if (collect.invoicePayment) await settleInvoices(deps, collect.invoicePayment, report, now);
  }

  // 2. Assess, 3. collect.
  const terms = deps.terms ?? DEFAULT_FEE_TERMS;
  const snapshotCache = new Map<Period, BasisSnapshot | undefined>();
  let pullIndex = 0;
  for (const c of await deps.store.clients()) {
    const skip = (reason: FeeSkipReason, detail?: string) =>
      report.skipped.push({ accountId: c.accountId, reason, ...(detail ? { detail } : {}) });
    if (c.accountId === deps.agent) {
      skip("agent-account");
      continue;
    }
    if (!c.move) {
      skip("no-move");
      continue;
    }
    if (deps.floor) {
      const tier = decideTier(
        c.move.stake,
        c.move.rFrom,
        c.move.rTo,
        deps.floor.usdPerHbar,
        deps.floor.floorUsd ?? PAID_TIER_FLOOR_USD,
        { ...DEFAULT_PROJECTION_TERMS, feeBps: terms.feeBps, horizonDays: terms.horizonDays },
      );
      if (tier.tier !== "paid") {
        skip("below-floor", tier.reason);
        report.problems.push({
          accountId: c.accountId,
          detail: `paid client below the fee floor (${tier.reason})`,
        });
        continue;
      }
    }
    let account: Account;
    try {
      account = await deps.account(c.accountId);
    } catch (err) {
      skip("account-unavailable", errorText(err));
      continue;
    }
    if (account.deleted) {
      skip("account-deleted");
      continue;
    }
    if (account.decline_reward) {
      skip("declines-reward");
      continue;
    }
    if (account.staked_node_id !== c.move.toNode) {
      skip("moved-away", `staked to ${account.staked_node_id ?? "no node"}, moved to ${c.move.toNode}`);
      report.problems.push({ accountId: c.accountId, detail: "holder left the target node: assess by hand" });
      continue;
    }

    let computed: Outcome<Computed>;
    try {
      computed = await computeAssessment(deps, c.accountId, c.move, month, snapshotCache);
    } catch (err) {
      report.problems.push({ accountId: c.accountId, detail: `assessment: ${errorText(err)}` });
      continue;
    }
    if (!computed.ok) {
      skip(computed.reason, computed.detail);
      if (computed.reason === "basis-missing" || computed.reason === "balance-missing")
        report.problems.push({
          accountId: c.accountId,
          detail: `${computed.reason}: ${computed.detail ?? ""}`,
        });
      continue;
    }
    const { assessment, basisHashes, basisRange } = computed.value;

    let holder: string;
    try {
      holder = await deps.holderRef(c.accountId, c.optHashInLedger);
    } catch (err) {
      skip("holder-ref", errorText(err));
      report.problems.push({ accountId: c.accountId, detail: `ledger name: ${errorText(err)}` });
      continue;
    }
    const root = await basisRoot(basisHashes);
    const msg = feeAssessedLedgerMessage(holder, assessment, [root], month.to, now, terms.feeBps, basisRange);
    const row: FeeAssessmentRow = {
      id: msg.id,
      accountId: c.accountId,
      pdFrom: assessment.periodFrom,
      pdTo: assessment.periodTo,
      extra: assessment.extra,
      forfeitNet: assessment.forfeitNet,
      fee: assessment.fee,
      basisHashes,
    };
    let stored: AssessedEntry["stored"] = "dry-run";
    if (!dryRun) {
      stored = await deps.store.recordAssessment(
        row,
        { msgId: msg.id, payload: encodeLedgerMessage(msg) },
        month,
      );
    }
    report.assessed.push({
      accountId: c.accountId,
      holder,
      assessmentId: msg.id,
      pdFrom: row.pdFrom,
      pdTo: row.pdTo,
      periods: row.pdTo - row.pdFrom + 1,
      extra: row.extra,
      forfeitNet: row.forfeitNet,
      fee: row.fee,
      basisHashes,
      basisRoot: root,
      stored,
    });
    if (stored !== "recorded" && stored !== "duplicate" && stored !== "dry-run") {
      const prior = await deps.store.assessmentForMonth(c.accountId, month);
      report.problems.push({
        accountId: c.accountId,
        detail: `assessment ${msg.id} not stored (${stored})${prior ? `; stored: ${prior.id} fee ${prior.fee}` : ""}`,
      });
      continue;
    }

    if (c.walletKind === "ledger") {
      if (row.fee > 0n)
        report.invoicesDue.push({ accountId: c.accountId, assessmentId: msg.id, fee: row.fee });
      else report.notPulled.push({ accountId: c.accountId, assessmentId: msg.id, reason: "zero-fee" });
      continue;
    }
    try {
      await collectOne(
        deps,
        report,
        { accountId: c.accountId, assessmentId: msg.id, fee: row.fee, balance: account.balance.balance },
        collect && network === "testnet" ? { network, collect, index: pullIndex++ } : undefined,
        now,
      );
    } catch (err) {
      report.problems.push({ accountId: c.accountId, detail: `collect: ${errorText(err)}` });
    }
  }

  if (collect && opts.confirmAfterMs !== undefined && report.pulled.length > 0) {
    const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
    await sleep(opts.confirmAfterMs);
    await confirmPulls(deps, collect, report, now, new Set(report.pulled.map((p) => p.txId)));
  }
  return report;
}
