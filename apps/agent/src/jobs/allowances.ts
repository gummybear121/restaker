import type { LedgerMessage } from "@restaker/core";
import {
  allowanceLedgerMessage,
  encodeLedgerMessage,
  holderKey,
  isHashedHolder,
  mirrorTimestampSeconds,
  parseMirrorJson,
  periodOf,
} from "@restaker/core";
import type {
  AllowanceChange,
  AllowanceChangeState,
  AllowanceWatchRow,
  Db,
  AllowanceSeen,
  NextFee,
  RecordAllowanceResult,
  RecordAllowanceSeenResult,
} from "@restaker/db";
import { allowanceWatchClients, nextFees, recordAllowanceChange, recordAllowanceSeen } from "@restaker/db";
import type { CryptoAllowance, Mirror } from "@restaker/hedera";
import { fetchCryptoAllowance } from "@restaker/hedera";
import { z } from "zod";
import type { HealthCheck } from "./health.ts";
import type { HolderRef } from "./reconcile.ts";

/**
 * Allowance watcher (build plan Section 4.3 `allowance`, Section 4.5 hourly with `reconcile`, Phase 4 C
 * "an allowance revoked or below the next fee", Phase 4 H "allowance revocations").
 *
 * For every watched client it reads the holder's HIP-336 HBAR allowance to the agent account from the
 * mirror and compares the approved amount (`amount_granted`) with clients.allowance_cap:
 * - none recorded (or 0) and now approved: `granted`; approved and now another amount: `changed`;
 * - recorded and now approved at 0: `revoked` (cap 0).
 * A change is published only with the transaction that made it: the allowance record's timestamp.from
 * is the consensus timestamp of the approving CRYPTOAPPROVEALLOWANCE (pulls lower `amount` but keep it;
 * checked on mainnet, see allowances.test.ts), and the mirror must show a successful one there.
 * HBAR allowances are revoked by approving 0 (CRYPTODELETEALLOWANCE removes NFT allowances only).
 * The mirror does not list zero allowances in practice, so a revoked allowance usually reads as absent:
 * then there is no timestamp to find the transaction by, nothing is published or recorded, and the run
 * reports it as unconfirmed and alerts "revoked" until it is resolved.
 *
 * Every successful read also stores what is left of the allowance (`amount`, 0 when none is listed) and
 * the run time in clients.allowance_remaining / allowance_seen_at, whether or not the cap changed.
 *
 * The message's `ts` and `pd` are those of the consensus timestamp, so a re-run builds the same payload.
 * Privacy: the message id is `allowance:<tx>`, and a transaction ID starts with its payer (the holder),
 * so for a holder published as a salted hash the id is `allowance:<hash key>:<consensus seconds>`.
 */

export interface AllowanceStore {
  watchedClients(): Promise<AllowanceWatchRow[]>;
  nextFees(accountIds: readonly string[]): Promise<Map<string, NextFee>>;
  recordChange(c: AllowanceChange): Promise<RecordAllowanceResult>;
  /** Stores the remaining allowance and the read time; called for every allowance read. */
  recordSeen(s: AllowanceSeen): Promise<RecordAllowanceSeenResult>;
}

export function dbAllowanceStore(db: Db): AllowanceStore {
  return {
    watchedClients: () => allowanceWatchClients(db),
    nextFees: (ids) => nextFees(db, ids),
    recordChange: (c) => recordAllowanceChange(db, c),
    recordSeen: (s) => recordAllowanceSeen(db, s),
  };
}

export interface AllowanceWatchDeps {
  mirror: Mirror;
  store: AllowanceStore;
  holderRef: HolderRef;
  /** The agent account: the spender of every fee allowance. */
  agentAccountId: string;
  /** audit_log.actor; default "agent:allowances". */
  actor?: string;
}

// ── The approving transaction ─────────────────────────────────────────────

const TIMESTAMP = /^\d+\.\d{9}$/;

/** The mirror transaction at a consensus timestamp (there is at most one). */
export function allowanceTxPath(consensusTimestamp: string): string {
  if (!TIMESTAMP.test(consensusTimestamp)) throw new Error(`not a mirror timestamp: ${consensusTimestamp}`);
  return `/api/v1/transactions?timestamp=${consensusTimestamp}&limit=2`;
}

const TxPageSchema = z.object({
  transactions: z.array(
    z.object({
      transaction_id: z.string(),
      consensus_timestamp: z.string(),
      name: z.string(),
      result: z.string(),
    }),
  ),
});

export type AllowanceTxLookup = { found: true; tx: string } | { found: false; reason: string };

/**
 * The approving transaction from a GET allowanceTxPath body: a successful CRYPTOAPPROVEALLOWANCE at
 * exactly `consensusTimestamp`. Inner transactions of an atomic batch qualify (they carry their own ID).
 */
export function readAllowanceTx(text: string, consensusTimestamp: string): AllowanceTxLookup {
  const at = TxPageSchema.parse(parseMirrorJson(text)).transactions.filter(
    (t) => t.consensus_timestamp === consensusTimestamp,
  );
  if (at.length !== 1) return { found: false, reason: `${at.length} transactions at ${consensusTimestamp}` };
  const t = at[0];
  if (!t) return { found: false, reason: `no transaction at ${consensusTimestamp}` };
  if (t.name !== "CRYPTOAPPROVEALLOWANCE")
    return { found: false, reason: `the transaction at ${consensusTimestamp} is ${t.name}` };
  if (t.result !== "SUCCESS")
    return { found: false, reason: `the transaction at ${consensusTimestamp} is ${t.result}` };
  if (!/^\d+\.\d+\.\d+-\d+-\d+$/.test(t.transaction_id))
    return { found: false, reason: `unexpected transaction ID ${t.transaction_id}` };
  return { found: true, tx: t.transaction_id };
}

export async function findAllowanceTx(
  mirror: Mirror,
  consensusTimestamp: string,
): Promise<AllowanceTxLookup> {
  const res = await mirror.get(allowanceTxPath(consensusTimestamp));
  return readAllowanceTx(res.text, consensusTimestamp);
}

// ── Change detection and the message ──────────────────────────────────────

/**
 * The change from the recorded cap to what the mirror shows, or undefined for none. `current` undefined
 * means the mirror lists no allowance. A re-approval of the recorded amount is not a change: the
 * message would carry the same cap and state.
 */
export function allowanceChange(
  recorded: bigint | null,
  current: CryptoAllowance | undefined,
): { state: AllowanceChangeState; cap: bigint } | undefined {
  const was = recorded ?? 0n;
  const now = current?.granted ?? 0n;
  if (now === was) return undefined;
  if (now === 0n) return { state: "revoked", cap: 0n };
  return { state: was === 0n ? "granted" : "changed", cap: now };
}

/**
 * The `allowance` message for the outbox. `ts` and `pd` are the change's consensus time. A hashed
 * holder's id leaves out the transaction ID (its payer is the holder): `allowance:<hash key>:<seconds>`.
 */
export function allowanceLedgerRow(
  holder: string,
  cap: bigint,
  state: AllowanceChangeState,
  tx: string,
  consensusTimestamp: string,
): { msgId: string; payload: string } {
  const seconds = mirrorTimestampSeconds(consensusTimestamp);
  const nanos = Number(consensusTimestamp.slice(-9));
  const at = new Date(seconds * 1000 + Math.floor(nanos / 1_000_000));
  const msg: LedgerMessage = allowanceLedgerMessage(holder, cap, state, tx, periodOf(seconds), at);
  const published = isHashedHolder(holder)
    ? { ...msg, id: `allowance:${holderKey(holder)}:${seconds}` }
    : msg;
  return { msgId: published.id, payload: encodeLedgerMessage(published) };
}

// ── The run ───────────────────────────────────────────────────────────────

export interface AllowanceObservation {
  accountId: string;
  walletKind: AllowanceWatchRow["walletKind"];
  tier: AllowanceWatchRow["tier"];
  /** clients.allowance_cap before this run. */
  recorded: bigint | null;
  /** The mirror's approved amount; null when it lists no allowance. */
  granted: bigint | null;
  /** What the agent may still pull, tinybar (0 when none is listed). */
  remaining: bigint;
  /** The allowance record's timestamp.from, when listed. */
  since?: string;
  nextFee?: NextFee;
}

export interface AllowanceChangeRecord {
  accountId: string;
  state: AllowanceChangeState;
  before: bigint | null;
  cap: bigint;
  tx: string;
  ledgerMsgId: string;
  result: RecordAllowanceResult;
}

export interface UnconfirmedChange {
  accountId: string;
  state: AllowanceChangeState;
  before: bigint | null;
  cap: bigint;
  reason: string;
}

export type AllowanceAlertKind = "revoked" | "below-next-fee" | "unreadable";

export interface AllowanceAlert {
  kind: AllowanceAlertKind;
  accountId: string;
  detail: string;
}

export interface AllowanceReport {
  at: string;
  spender: string;
  clients: number;
  observed: AllowanceObservation[];
  changes: AllowanceChangeRecord[];
  /** Changes seen but not published: the approving transaction could not be determined. */
  unconfirmed: UnconfirmedChange[];
  errors: { accountId: string; error: string }[];
  alerts: AllowanceAlert[];
}

const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));

const hbar = (t: bigint) => {
  const whole = t / 100_000_000n;
  const frac = (t % 100_000_000n).toString().padStart(8, "0").replace(/0+$/, "");
  return `${whole}${frac ? `.${frac}` : ""} HBAR`;
};

/**
 * The Phase 4 C alerts in a report (pure, for the health check):
 * - revoked: a recorded allowance (cap > 0) the mirror now lists at 0 or not at all, whether or not
 *   the change could be published (once a revocation is recorded the cap is 0 and the alert stops);
 * - below-next-fee: the remaining allowance is under the latest unpaid assessment (Ledger holders,
 *   who pay by invoice, excepted);
 * - unreadable: the client's allowance could not be read or recorded this run.
 */
export function allowanceAlerts(report: Omit<AllowanceReport, "alerts">): AllowanceAlert[] {
  const alerts: AllowanceAlert[] = [];
  for (const o of report.observed) {
    const gone = o.granted === null || o.granted === 0n;
    if (gone && o.recorded !== null && o.recorded > 0n) {
      alerts.push({
        kind: "revoked",
        accountId: o.accountId,
        detail: `allowance of ${hbar(o.recorded)} to ${report.spender} ${o.granted === null ? "no longer listed on the mirror" : "approved at 0"}`,
      });
      continue;
    }
    if (o.nextFee && o.walletKind !== "ledger" && o.remaining < o.nextFee.fee) {
      alerts.push({
        kind: "below-next-fee",
        accountId: o.accountId,
        detail: `remaining allowance ${hbar(o.remaining)} is below the next fee ${hbar(o.nextFee.fee)} (${o.nextFee.assessmentId})`,
      });
    }
  }
  for (const e of report.errors) alerts.push({ kind: "unreadable", accountId: e.accountId, detail: e.error });
  return alerts;
}

/** A health check over the latest report (skipped before the first run). */
export function allowanceHealthCheck(report: AllowanceReport | undefined): HealthCheck {
  const name = "allowances";
  if (!report) return { name, status: "skipped", detail: "the allowance watcher has not run yet" };
  if (report.alerts.length === 0)
    return { name, status: "ok", detail: `${report.clients} allowances checked at ${report.at}` };
  return {
    name,
    status: "alert",
    detail: report.alerts.map((a) => `${a.kind} ${a.accountId}: ${a.detail}`).join("; "),
  };
}

/** One pass over the watched clients (hourly, with the reconciler). */
export async function runAllowanceWatch(
  deps: AllowanceWatchDeps,
  opts: { now: Date },
): Promise<AllowanceReport> {
  const actor = deps.actor ?? "agent:allowances";
  const spender = deps.agentAccountId;
  const rows = await deps.store.watchedClients();
  const fees = await deps.store.nextFees(rows.map((r) => r.accountId));
  const report: Omit<AllowanceReport, "alerts"> = {
    at: opts.now.toISOString(),
    spender,
    clients: rows.length,
    observed: [],
    changes: [],
    unconfirmed: [],
    errors: [],
  };

  for (const row of rows) {
    const accountId = row.accountId;
    let current: CryptoAllowance | undefined;
    try {
      current = await fetchCryptoAllowance(deps.mirror, accountId, spender);
    } catch (e) {
      report.errors.push({ accountId, error: errorText(e) });
      continue;
    }
    const nextFee = fees.get(accountId);
    report.observed.push({
      accountId,
      walletKind: row.walletKind,
      tier: row.tier,
      recorded: row.allowanceCap,
      granted: current?.granted ?? null,
      remaining: current?.remaining ?? 0n,
      ...(current ? { since: current.since } : {}),
      ...(nextFee ? { nextFee } : {}),
    });

    // The remaining amount on every read, changed or not ("older": a later run already wrote; "not-found":
    // the client is gone, which recordChange reports if it matters).
    try {
      await deps.store.recordSeen({ accountId, remaining: current?.remaining ?? 0n, seenAt: opts.now });
    } catch (e) {
      report.errors.push({ accountId, error: `remaining allowance not stored: ${errorText(e)}` });
    }

    const change = allowanceChange(row.allowanceCap, current);
    if (!change) continue;
    const unconfirmed = (reason: string) =>
      report.unconfirmed.push({ accountId, ...change, before: row.allowanceCap, reason });
    if (!current) {
      unconfirmed("the mirror lists no allowance, so the revoking transaction cannot be identified");
      continue;
    }
    try {
      const found = await findAllowanceTx(deps.mirror, current.since);
      if (!found.found) {
        unconfirmed(found.reason);
        continue;
      }
      const holder = await deps.holderRef(accountId, row.optHashInLedger);
      const ledger = allowanceLedgerRow(holder, change.cap, change.state, found.tx, current.since);
      const result = await deps.store.recordChange({
        accountId,
        before: row.allowanceCap,
        cap: change.cap,
        state: change.state,
        tx: found.tx,
        consensusTimestamp: current.since,
        remaining: current.remaining,
        ledger,
        actor,
      });
      report.changes.push({
        accountId,
        ...change,
        before: row.allowanceCap,
        tx: found.tx,
        ledgerMsgId: ledger.msgId,
        result,
      });
      if (result === "stale" || result === "ledger-conflict" || result === "not-found")
        report.errors.push({ accountId, error: `allowance change not recorded: ${result}` });
    } catch (e) {
      report.errors.push({ accountId, error: errorText(e) });
    }
  }
  return { ...report, alerts: allowanceAlerts(report) };
}
