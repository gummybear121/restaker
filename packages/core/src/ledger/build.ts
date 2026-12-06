import { formatDec } from "../decimal.ts";
import { DEFAULT_FEE_TERMS, type FeeTerms } from "../fee.ts";
import { type AllocatorParams, WF_V1_PARAMS } from "../move-economics.ts";
import { balanceRatio } from "../network-rate.ts";
import type { Snapshot } from "../snapshot.ts";
import { TINYBARS_PER_HBAR, type Tinybar } from "../units.ts";
import type { Proposal } from "../allocator.ts";
import type { FeeAssessment } from "../fee.ts";
import type { PayoutReason } from "../payout-keeper.ts";
import { periodDate } from "../units.ts";
import { decisionSetRoot } from "./merkle.ts";
import type { LedgerMessage } from "./messages.ts";

export * from "./merkle.ts";
export * from "./pnl.ts";

/**
 * The daily `snapshot` ledger message (Section 4.3): anchors the archive digest on HCS with the
 * values a reader needs to check it. R and T are of the period before `pd` (see ADR-0011); T is in
 * tinybar, whole-HBAR precise. The id `snapshot:<pd>` makes it idempotent in the outbox.
 */
export function snapshotLedgerMessage(
  snapshot: Snapshot,
  digest: string,
  source: string,
  at: Date,
): Extract<LedgerMessage, { t: "snapshot" }> {
  const T = (snapshot.previousRewardedStakeHbar ?? 0n) * TINYBARS_PER_HBAR;
  return {
    p: "restaker",
    v: 1,
    t: "snapshot",
    id: `snapshot:${snapshot.period}`,
    pd: snapshot.period,
    ts: at.toISOString(),
    R: snapshot.previousRate.toString(),
    T: T.toString(),
    b: formatDec(balanceRatio(snapshot.unreservedBalance)),
    nodes: snapshot.nodes.length,
    sha: digest,
    src: source,
  };
}

type Msg<T extends LedgerMessage["t"]> = Extract<LedgerMessage, { t: T }>;

const head = (id: string, pd: number, at: Date) =>
  ({ p: "restaker", v: 1, id, pd, ts: at.toISOString() }) as const;

/** The allocator version published in every `algo` message (Section 3.3 "wf-v1"). */
export const ALGO_VERSION = "wf-v1.0.0";

/**
 * The `algo` message (Section 4.3): the version, every parameter that changes a decision or a fee,
 * and the hash of the code that applies them. Published on every parameter or code change; the id
 * includes the code hash, so a new build is a new message and a re-run of the same build is not.
 */
export function algoLedgerMessage(
  codeHash: string,
  pd: number,
  at: Date,
  params: AllocatorParams = WF_V1_PARAMS,
  fee: Readonly<Omit<FeeTerms, "firstPeriod">> = DEFAULT_FEE_TERMS,
): Msg<"algo"> {
  if (!/^[0-9a-f]{7,64}$/.test(codeHash)) throw new RangeError(`code hash must be hex: ${codeHash}`);
  return {
    ...head(`algo:${ALGO_VERSION}:${codeHash.slice(0, 16)}`, pd, at),
    t: "algo",
    algo: ALGO_VERSION,
    params: {
      bufferBps: Number(params.bufferBps),
      hysteresisBps: Number(params.hysteresisBps),
      H: Number(params.horizonDays),
      minGainMultiple: Number(params.minGainMultiple),
      forfeitDays: Number(params.forfeitDays),
      feeBps: Number(fee.feeBps),
      feeHorizonDays: fee.horizonDays,
    },
    codeHash,
  };
}

/** Builder funding (`capital`): kept out of revenue. One message per funding transaction. */
export function capitalLedgerMessage(
  amount: Tinybar,
  from: string,
  tx: string,
  note: string,
  pd: number,
  at: Date,
): Msg<"capital"> {
  if (amount <= 0n) throw new RangeError(`capital must be positive: ${amount}`);
  return { ...head(`capital:${tx}`, pd, at), t: "capital", amt: amount.toString(), from, tx, note };
}

/**
 * A `cost` event. HCS fees are batched daily (id `cost:hcs:<pd>`); any other cost is keyed by its
 * transaction ID or invoice hash, one of which is required.
 */
export function costLedgerMessage(
  kind: Msg<"cost">["kind"],
  amount: Tinybar,
  currency: Msg<"cost">["cur"],
  pd: number,
  at: Date,
  ref: { tx?: string; inv?: string } = {},
): Msg<"cost"> {
  if (amount < 0n) throw new RangeError(`cost must not be negative: ${amount}`);
  const key = kind === "hcs" ? String(pd) : (ref.tx ?? ref.inv?.slice(0, 32));
  if (key === undefined) throw new RangeError(`a ${kind} cost needs a transaction ID or an invoice hash`);
  return {
    ...head(`cost:${kind}:${key}`, pd, at),
    t: "cost",
    kind,
    amt: amount.toString(),
    cur: currency,
    ...(ref.tx ? { tx: ref.tx } : {}),
    ...(ref.inv ? { inv: ref.inv } : {}),
  };
}

// ---------------------------------------------------------------------------------------------------
// The other Section 4.3 messages. Every id is deterministic, so a re-run is a duplicate in the outbox.
// ---------------------------------------------------------------------------------------------------

const MAX_ID = 64;
const TX_ID = /^\d+\.\d+\.\d+-\d+-\d+$/;
const HOLDER = /^(\d+\.\d+\.\d+|h:[0-9a-f]{16,64})$/;

function checkedId(id: string): string {
  if (id.length > MAX_ID)
    throw new RangeError(`message id is ${id.length} characters; the limit is ${MAX_ID}`);
  return id;
}

function checkTx(tx: string): void {
  if (!TX_ID.test(tx)) throw new RangeError(`not a transaction ID (shard.realm.num-seconds-nanos): ${tx}`);
}

/**
 * The part of a message id that names the holder: the account ID, or for a salted hash its first 32
 * hex digits (`h:<32 hex>`), so ids stay under 64 characters and never reveal a hashed holder.
 */
export function holderKey(holder: string): string {
  if (!HOLDER.test(holder)) throw new RangeError(`not an account ID or salted holder hash: ${holder}`);
  return holder.startsWith("h:") ? holder.slice(0, 34) : holder;
}

/** True when a ledger holder is a salted hash rather than an account ID. */
export function isHashedHolder(holder: string): boolean {
  return holderKey(holder).startsWith("h:");
}

const ACCOUNT_ID = /^\d+\.\d+\.\d+$/;

/** The shortest ledger holder salt accepted. */
export const MIN_LEDGER_SALT_LENGTH = 16;

/**
 * The ledger cannot publish a holder as they asked: they opted into a salted hash and no usable salt
 * is configured. Thrown instead of falling back to the account ID.
 */
export class LedgerHolderSaltError extends Error {
  override name = "LedgerHolderSaltError";
}

/** Throws LedgerHolderSaltError unless `salt` is long enough to key the holder hash. */
export function checkLedgerSalt(salt: string): void {
  if (salt.length < MIN_LEDGER_SALT_LENGTH) {
    throw new LedgerHolderSaltError(
      `the ledger holder salt must be at least ${MIN_LEDGER_SALT_LENGTH} characters`,
    );
  }
}

interface HmacSubtle {
  importKey(
    format: "raw",
    key: Uint8Array,
    algorithm: { name: "HMAC"; hash: "SHA-256" },
    extractable: false,
    usages: ["sign"],
  ): Promise<unknown>;
  sign(algorithm: "HMAC", key: unknown, data: Uint8Array): Promise<ArrayBuffer>;
}

/**
 * How a holder appears in the public ledger (clients.opt_hash_in_ledger): the account ID, or when
 * they opted in `h:` + the first 32 lowercase hex digits of HMAC-SHA256(key = salt, message = account
 * ID), both UTF-8. The one implementation of the holder hash; the schema accepts 16 to 64 hex digits.
 * Throws LedgerHolderSaltError when the holder opted in and there is no salt (never falls back to the
 * account ID), or when a salt is given but too short. Async: HMAC comes from the Web Crypto API.
 */
export async function ledgerHolder(
  accountId: string,
  salt: string | undefined,
  optHash: boolean,
): Promise<string> {
  if (!ACCOUNT_ID.test(accountId)) throw new RangeError(`account ID must be in 0.0.x form: ${accountId}`);
  if (salt !== undefined) checkLedgerSalt(salt);
  if (!optHash) return accountId;
  if (salt === undefined) {
    throw new LedgerHolderSaltError(`${accountId} opted into a salted hash but no ledger salt is configured`);
  }
  // Typed loosely on purpose: crypto.subtle is undefined in a browser page served over plain HTTP.
  const subtle = (globalThis as { crypto?: { subtle?: HmacSubtle } }).crypto?.subtle;
  if (!subtle) {
    throw new Error("Web Crypto is not available here (browsers expose it only on HTTPS or localhost)");
  }
  const utf8 = new TextEncoder();
  const key = await subtle.importKey("raw", utf8.encode(salt), { name: "HMAC", hash: "SHA-256" }, false, [
    "sign",
  ]);
  const mac = new Uint8Array(await subtle.sign("HMAC", key, utf8.encode(accountId)));
  return `h:${Array.from(mac.subarray(0, 16), (b) => b.toString(16).padStart(2, "0")).join("")}`;
}

/**
 * Decision id `decision:<pd>:<holderKey>`. Proposals are unique per (period, account), so this is
 * unique per day. Do not use it as the proposal ID (proposals.id): the proposal ID goes into the
 * holder's on-chain memo `restaker:move:<id>`, so it must be opaque and never derived from the holder.
 */
export function decisionId(pd: number, holder: string): string {
  return checkedId(`decision:${pd}:${holderKey(holder)}`);
}

/** A `decision` message for one allocator proposal. `holder` is the ledger name (account or salted hash). */
export function decisionLedgerMessage(
  proposal: Proposal,
  at: Date,
  holder: string = proposal.accountId,
): Msg<"decision"> {
  return {
    ...head(decisionId(proposal.period, holder), proposal.period, at),
    t: "decision",
    c: holder,
    from: proposal.fromNode,
    to: proposal.toNode,
    b: proposal.stake.toString(),
    rFrom: proposal.rateOld.toString(),
    rTo: proposal.rateNew.toString(),
    gainDay: proposal.projectedDailyGain.toString(),
    forfeit: proposal.forfeit.toString(),
    snap: proposal.snapshotHash,
    algo: proposal.algoVersion,
  };
}

/** Above this many decisions in a day, one `decision_set` replaces the individual messages. */
export const DECISION_SET_THRESHOLD = 50;

/**
 * The `decision_set` message (id `decision_set:<pd>`): the Merkle root over the day's decisions (see
 * ledger/merkle.ts for the leaf and tree definition), their count and the allocator version. All
 * decisions must be of period `pd` and of one algorithm version.
 */
export async function decisionSetLedgerMessage(
  decisions: readonly Msg<"decision">[],
  pd: number,
  at: Date,
): Promise<Msg<"decision_set">> {
  const first = decisions[0];
  if (!first) throw new RangeError("a decision set needs at least one decision");
  for (const d of decisions) {
    if (d.pd !== pd) throw new RangeError(`decision ${d.id} is of period ${d.pd}, not ${pd}`);
    if (d.algo !== first.algo)
      throw new RangeError(`decisions mix algorithm versions ${first.algo} and ${d.algo}`);
  }
  const { root, count } = await decisionSetRoot(decisions);
  return { ...head(`decision_set:${pd}`, pd, at), t: "decision_set", root, count, algo: first.algo };
}

/**
 * What to publish for a day's decisions: each `decision` message when there are at most `threshold`,
 * otherwise one `decision_set` (the decisions are then served off-chain with `decisionProof`).
 */
export async function decisionLedgerMessages(
  decisions: readonly Msg<"decision">[],
  pd: number,
  at: Date,
  threshold: number = DECISION_SET_THRESHOLD,
): Promise<Msg<"decision">[] | [Msg<"decision_set">]> {
  if (decisions.length <= threshold) return [...decisions];
  return [await decisionSetLedgerMessage(decisions, pd, at)];
}

/**
 * `move_executed` (id `move_executed:<dec>`), the same message the reconciler emits as
 * `ReconcileOutcome.event`; `pd` is the period of the confirming consensus timestamp. `tx` is
 * published only when the holder is published by account ID: a transaction ID starts with the payer's
 * account, so it would re-identify a holder published as a salted hash.
 */
export function moveExecutedLedgerMessage(
  move: { holder: string; from: number; to: number; tx: string; dec: string },
  pd: number,
  at: Date,
): Msg<"move_executed"> {
  checkTx(move.tx);
  holderKey(move.holder);
  return {
    ...head(checkedId(`move_executed:${move.dec}`), pd, at),
    t: "move_executed",
    c: move.holder,
    from: move.from,
    to: move.to,
    ...(isHashedHolder(move.holder) ? {} : { tx: move.tx }),
    dec: move.dec,
  };
}

/** `payout_trigger` (id `payout_trigger:<tx>`): one per trigger transaction. */
export function payoutTriggerLedgerMessage(
  holder: string,
  tx: string,
  reason: PayoutReason,
  pd: number,
  at: Date,
): Msg<"payout_trigger"> {
  checkTx(tx);
  holderKey(holder);
  return { ...head(`payout_trigger:${tx}`, pd, at), t: "payout_trigger", c: holder, tx, reason };
}

/**
 * `allowance` (id `allowance:<tx>`): a change to the holder's HBAR allowance to the agent, keyed by
 * the approve or delete-allowance transaction the reconciler saw. `cap` is the allowance after the
 * change, tinybar (0 when revoked). The cap is a limit, not money moved: it is never P&L.
 */
export function allowanceLedgerMessage(
  holder: string,
  cap: Tinybar,
  state: Msg<"allowance">["state"],
  tx: string,
  pd: number,
  at: Date,
): Msg<"allowance"> {
  checkTx(tx);
  holderKey(holder);
  if (cap < 0n) throw new RangeError(`allowance cap must not be negative: ${cap}`);
  if (state === "revoked" && cap !== 0n) throw new RangeError(`a revoked allowance has cap 0, not ${cap}`);
  return { ...head(`allowance:${tx}`, pd, at), t: "allowance", c: holder, cap: cap.toString(), state };
}

/** A fee rate in basis points as a decimal string: 1,500 → "0.15". */
export function feeRateString(feeBps: bigint): string {
  if (feeBps < 0n) throw new RangeError(`fee rate must not be negative: ${feeBps}`);
  const frac = (feeBps % 10_000n).toString().padStart(4, "0").replace(/0+$/, "");
  return frac ? `${feeBps / 10_000n}.${frac}` : `${feeBps / 10_000n}`;
}

/**
 * Assessment id `fee_assessed:<holderKey>:<YYYY-MM>`, the UTC month of the assessment's period `pd`:
 * one assessment per holder per month (Phase 2 task F, idempotency per (holder, month)). Use it as
 * fee_assessments.id; `fee_collected.asm` cites it.
 */
export function feeAssessmentId(holder: string, pd: number): string {
  return checkedId(`fee_assessed:${holderKey(holder)}:${periodDate(pd).slice(0, 7)}`);
}

/**
 * `fee_assessed`: the monthly assessment as computed by `assessFee`, with the archived snapshot
 * hashes it rests on (at most 10). Not revenue: only `fee_collected` is.
 */
export function feeAssessedLedgerMessage(
  holder: string,
  assessment: FeeAssessment,
  basis: readonly string[],
  pd: number,
  at: Date,
  feeBps: bigint = DEFAULT_FEE_TERMS.feeBps,
  basisRange?: { from: number; to: number },
): Msg<"fee_assessed"> {
  if (assessment.fee < 0n) throw new RangeError(`fee must not be negative: ${assessment.fee}`);
  if (basis.length > 10) throw new RangeError(`at most 10 basis hashes fit; got ${basis.length}`);
  if (basisRange && !(Number.isInteger(basisRange.from) && basisRange.from <= basisRange.to)) {
    throw new RangeError(`bad basis range ${basisRange.from}..${basisRange.to}`);
  }
  return {
    ...head(feeAssessmentId(holder, pd), pd, at),
    t: "fee_assessed",
    c: holder,
    pdFrom: assessment.periodFrom,
    pdTo: assessment.periodTo,
    extra: assessment.extra.toString(),
    forfeitNet: assessment.forfeitNet.toString(),
    rate: feeRateString(feeBps),
    fee: assessment.fee.toString(),
    basis: [...basis],
    ...(basisRange ? { basisFrom: basisRange.from, basisTo: basisRange.to } : {}),
  };
}

/**
 * `fee_collected` (id `fee_collected:<tx>`): one per successful allowance pull (`is_approval`
 * transfer). `asm` is the assessment's message id. This is the only revenue in the P&L.
 */
export function feeCollectedLedgerMessage(
  holder: string,
  fee: Tinybar,
  tx: string,
  asm: string,
  pd: number,
  at: Date,
): Msg<"fee_collected"> {
  checkTx(tx);
  holderKey(holder);
  if (fee <= 0n) throw new RangeError(`a collected fee must be positive: ${fee}`);
  return {
    ...head(`fee_collected:${tx}`, pd, at),
    t: "fee_collected",
    c: holder,
    fee: fee.toString(),
    tx,
    asm,
  };
}

/**
 * `correction` (id `correction:<refundTx>`, Section 5 L3): refers to the message it corrects and the
 * refund transfer. `refund` is the tinybar returned to the holder; it reduces revenue in `pd`.
 */
export function correctionLedgerMessage(
  ref: string,
  reason: string,
  refundTx: string,
  pd: number,
  at: Date,
  refund?: Tinybar,
): Msg<"correction"> {
  checkTx(refundTx);
  if (ref.length === 0 || ref.length > MAX_ID) throw new RangeError(`not a message id: ${ref}`);
  if (reason.length > 200) throw new RangeError(`reason is ${reason.length} characters; the limit is 200`);
  if (refund !== undefined && refund <= 0n) throw new RangeError(`a refund must be positive: ${refund}`);
  return {
    ...head(`correction:${refundTx}`, pd, at),
    t: "correction",
    ref,
    reason,
    refundTx,
    ...(refund !== undefined ? { amt: refund.toString() } : {}),
  };
}
