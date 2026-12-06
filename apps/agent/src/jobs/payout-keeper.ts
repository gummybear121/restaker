import type {
  Account,
  KeeperClient,
  KeeperSkip,
  Period,
  PayoutReason,
  PayoutTrigger,
  StakingConfig,
} from "@restaker/core";
import {
  DEFAULT_STAKING_CONFIG,
  mirrorTimestampSeconds,
  periodOf,
  periodStartSeconds,
  planPayoutTriggers,
} from "@restaker/core";
import type { Db, KeeperClientRow, PayoutTriggerRow, RecordTriggerResult, TriggerFee } from "@restaker/db";
import {
  dropPayoutTrigger,
  markPayoutTriggerConfirmed,
  markPayoutTriggerFailed,
  payoutKeeperClients,
  payoutTriggeredAccounts,
  recordPayoutTrigger,
  unconfirmedPayoutTriggers,
} from "@restaker/db";
import type {
  HbarTransfer,
  LedgerSigner,
  PayoutTriggerConfirmation,
  PayoutTriggerMethod,
} from "@restaker/hedera";
import {
  buildSignedPayoutTrigger,
  DEFAULT_PAYOUT_TRIGGER_METHOD,
  PAYOUT_TRIGGER_VALID_DURATION_S,
  payoutTriggerTransfers,
} from "@restaker/hedera";

/**
 * Payout keeper (build plan Phase 2 task E; jobs `payout-keeper` daily 12:00 and
 * `pre-assessment-trigger` on the 1st at 00:50). Decisions come from core `planPayoutTriggers`:
 *  - stale_365: every client whose stake_period_start is more than 300 periods old;
 *  - pre_assessment: paid clients, so the reward up to the assessed period is realised first.
 * Exactly-once per account and day, as the ledger writer does it: the trigger's transaction ID is
 * recorded before its bytes are sent; a trigger the mirror never shows after its valid window is
 * dropped (so the account can be triggered again); the mirror record sets reward_paid and its charged
 * fee becomes a `hedera_fee` cost. A failed or mismatched record is reported for a person.
 */
export interface PayoutTriggerStore {
  clients(): Promise<KeeperClientRow[]>;
  triggeredInPeriod(pd: Period): Promise<ReadonlySet<string>>;
  unconfirmed(limit: number): Promise<PayoutTriggerRow[]>;
  record(row: PayoutTriggerRow): Promise<RecordTriggerResult>;
  markConfirmed(txId: string, rewardPaid: bigint, fee: TriggerFee): Promise<boolean>;
  markFailed(txId: string, fee: TriggerFee): Promise<boolean>;
  drop(txId: string): Promise<boolean>;
}

export function dbPayoutTriggerStore(db: Db): PayoutTriggerStore {
  return {
    clients: () => payoutKeeperClients(db),
    triggeredInPeriod: (pd) => payoutTriggeredAccounts(db, pd),
    unconfirmed: (limit) => unconfirmedPayoutTriggers(db, limit),
    record: (row) => recordPayoutTrigger(db, row),
    markConfirmed: (txId, paid, fee) => markPayoutTriggerConfirmed(db, txId, paid, fee),
    markFailed: (txId, fee) => markPayoutTriggerFailed(db, txId, fee),
    drop: (txId) => dropPayoutTrigger(db, txId),
  };
}

export interface PayoutKeeperDeps {
  store: PayoutTriggerStore;
  /** Latest mirror state of one account (fetchAccount bound to the mirror). */
  account: (id: string) => Promise<Account>;
  /** node_ids in the latest snapshot. */
  liveNodeIds: () => Promise<ReadonlySet<number>>;
  /** The agent account: payer and only signer of every trigger. */
  payer: string;
  submitNodeAccountId: string;
  signer: LedgerSigner;
  /** The V7 method. Default one-tinybar until V7 decides. */
  method?: PayoutTriggerMethod;
  /** Sends signed bytes (sdkSender). A throw leaves the row recorded; the expiry rule recovers it. */
  send: (bytes: Uint8Array) => Promise<void>;
  /** Mirror check, normally confirmPayoutTrigger bound to the mirror. */
  confirm: (txId: string, account: string) => Promise<PayoutTriggerConfirmation>;
  /**
   * Last period the next fee assessment of a paid client covers (fee_assessments.pd_to). Default: the
   * last day of the previous calendar month (monthly assessment, Section 4.5).
   */
  assessmentPdTo?: (accountId: string, period: Period) => Period | undefined;
  config?: StakingConfig;
  sleep?: (ms: number) => Promise<void>;
}

export interface PayoutKeeperOptions {
  now: Date;
  /** Plan only: reads the store and the mirror, signs nothing, sends nothing, writes nothing. */
  dryRun?: boolean;
  /** Serve pre_assessment this run. Default: only in the first period of a calendar month. */
  preAssessment?: boolean;
  /** At most this many triggers are sent per run; the rest are reported as deferred. */
  maxTriggers?: number;
  /** Wait this long after sending, then confirm this run's triggers. Default: the next run confirms. */
  confirmAfterMs?: number;
}

export interface PayoutKeeperReport {
  period: Period;
  dryRun: boolean;
  method: PayoutTriggerMethod;
  preAssessment: boolean;
  /** Earlier (or, with confirmAfterMs, this run's) triggers the mirror confirmed. */
  confirmed: { accountId: string; txId: string; rewardPaid: bigint; chargedFee: bigint }[];
  /** Reached consensus but failed: the fee is recorded, the account may be triggered again. */
  failed: { accountId: string; txId: string; result: string; chargedFee: bigint }[];
  /** Not on the mirror yet, still inside the valid window (+ grace). */
  waiting: string[];
  /** Never reached consensus: removed so the account can be triggered again. */
  dropped: string[];
  planned: PayoutTrigger[];
  skipped: KeeperSkip[];
  sent: { accountId: string; txId: string; reason: PayoutReason }[];
  /** Dry run: what would be sent. */
  wouldSend: { accountId: string; reason: PayoutReason; transfers: HbarTransfer[] }[];
  /** Over maxTriggers this run. */
  deferred: string[];
  /** Needs a person: mirror or send errors, a record that is not our trigger. */
  problems: { accountId?: string; txId?: string; detail: string }[];
}

/** Mirror ingest lag allowance before an unseen trigger is declared dead. */
export const EXPIRY_GRACE_S = 300;
export const DEFAULT_MAX_TRIGGERS = 200;
/** Valid start this far in the past, so node clock skew never rejects it as in the future. */
const START_SKEW_MS = 5_000;
const CONFIRM_LIMIT = 500;

const validStartSeconds = (txId: string): number => Number(txId.split("-")[1]);

/** First period of the calendar month containing `period`. */
function monthStart(period: Period): Period {
  const d = new Date(periodStartSeconds(period) * 1000);
  return periodOf(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1) / 1000);
}

/** The last period of the calendar month before the one containing `period`. */
export function previousMonthEnd(period: Period): Period {
  return monthStart(period) - 1;
}

export function isFirstOfMonth(period: Period): boolean {
  return monthStart(period) === period;
}

async function confirmPass(
  deps: PayoutKeeperDeps,
  report: PayoutKeeperReport,
  now: Date,
  only?: ReadonlySet<string>,
): Promise<void> {
  const rows = (await deps.store.unconfirmed(CONFIRM_LIMIT)).filter((r) => !only || only.has(r.txId));
  for (const row of rows) {
    let c: PayoutTriggerConfirmation;
    try {
      c = await deps.confirm(row.txId, row.accountId);
    } catch (err) {
      report.problems.push({ accountId: row.accountId, txId: row.txId, detail: `mirror: ${String(err)}` });
      continue;
    }
    if (c.state === "not-found") {
      const dead =
        now.getTime() / 1000 > validStartSeconds(row.txId) + PAYOUT_TRIGGER_VALID_DURATION_S + EXPIRY_GRACE_S;
      if (dead && (await deps.store.drop(row.txId))) report.dropped.push(row.txId);
      else report.waiting.push(row.txId);
    } else if (c.state === "mismatch") {
      report.problems.push({ accountId: row.accountId, txId: row.txId, detail: `mismatch: ${c.reason}` });
    } else {
      const fee = { amount: c.chargedFee, pd: periodOf(mirrorTimestampSeconds(c.consensusTimestamp)) };
      if (c.state === "failed") {
        if (await deps.store.markFailed(row.txId, fee))
          report.failed.push({
            accountId: row.accountId,
            txId: row.txId,
            result: c.result,
            chargedFee: c.chargedFee,
          });
      } else if (await deps.store.markConfirmed(row.txId, c.rewardPaid, fee)) {
        report.confirmed.push({
          accountId: row.accountId,
          txId: row.txId,
          rewardPaid: c.rewardPaid,
          chargedFee: c.chargedFee,
        });
      }
    }
  }
}

async function keeperClients(
  deps: PayoutKeeperDeps,
  report: PayoutKeeperReport,
  period: Period,
): Promise<KeeperClient[]> {
  const pdTo = deps.assessmentPdTo ?? ((_: string, p: Period) => previousMonthEnd(p));
  const out: KeeperClient[] = [];
  for (const c of await deps.store.clients()) {
    if (c.accountId === deps.payer) continue; // never the agent itself
    let account: Account;
    try {
      account = await deps.account(c.accountId);
    } catch (err) {
      report.problems.push({ accountId: c.accountId, detail: `account read: ${String(err)}` });
      continue;
    }
    const to = report.preAssessment && c.tier === "paid" ? pdTo(c.accountId, period) : undefined;
    out.push({
      accountId: c.accountId,
      tier: c.tier,
      account,
      ...(to === undefined ? {} : { assessmentPdTo: to }),
    });
  }
  return out;
}

export async function runPayoutKeeper(
  deps: PayoutKeeperDeps,
  opts: PayoutKeeperOptions,
): Promise<PayoutKeeperReport> {
  const period = periodOf(Math.floor(opts.now.getTime() / 1000));
  const method = deps.method ?? DEFAULT_PAYOUT_TRIGGER_METHOD;
  const dryRun = opts.dryRun ?? false;
  const report: PayoutKeeperReport = {
    period,
    dryRun,
    method,
    preAssessment: opts.preAssessment ?? isFirstOfMonth(period),
    confirmed: [],
    failed: [],
    waiting: [],
    dropped: [],
    planned: [],
    skipped: [],
    sent: [],
    wouldSend: [],
    deferred: [],
    problems: [],
  };

  // Settle earlier triggers first: a dropped or failed one frees its account for today.
  if (!dryRun) await confirmPass(deps, report, opts.now);

  const clients = await keeperClients(deps, report, period);
  const plan = planPayoutTriggers(
    {
      period,
      clients,
      liveNodeIds: await deps.liveNodeIds(),
      triggeredThisPeriod: await deps.store.triggeredInPeriod(period),
    },
    deps.config ?? DEFAULT_STAKING_CONFIG,
  );
  report.planned = plan.triggers;
  report.skipped = plan.skipped;

  const max = opts.maxTriggers ?? DEFAULT_MAX_TRIGGERS;
  for (const [i, t] of plan.triggers.entries()) {
    if (i >= max) {
      report.deferred.push(t.accountId);
      continue;
    }
    if (dryRun) {
      report.wouldSend.push({
        accountId: t.accountId,
        reason: t.reason,
        transfers: payoutTriggerTransfers(method, t.accountId, deps.payer),
      });
      continue;
    }
    // Distinct valid starts give each trigger its own transaction ID within one run.
    const signed = await buildSignedPayoutTrigger(
      {
        account: t.accountId,
        payer: deps.payer,
        submitNodeAccountId: deps.submitNodeAccountId,
        validStart: new Date(opts.now.getTime() - START_SKEW_MS + i),
        method,
      },
      deps.signer,
    );
    const recorded = await deps.store.record({
      accountId: t.accountId,
      txId: signed.transactionId,
      reason: t.reason,
    });
    if (recorded !== "recorded") {
      report.skipped.push({ accountId: t.accountId, reasons: t.reasons, skip: "already-triggered" });
      continue;
    }
    report.sent.push({ accountId: t.accountId, txId: signed.transactionId, reason: t.reason });
    try {
      await deps.send(signed.bytes);
    } catch (err) {
      report.problems.push({
        accountId: t.accountId,
        txId: signed.transactionId,
        detail: `send failed (dropped after expiry if unseen): ${String(err)}`,
      });
    }
  }

  if (!dryRun && opts.confirmAfterMs !== undefined && report.sent.length > 0) {
    const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
    await sleep(opts.confirmAfterMs);
    await confirmPass(deps, report, opts.now, new Set(report.sent.map((s) => s.txId)));
  }
  return report;
}
