import { formatDec } from "../decimal.ts";
import { DEFAULT_FEE_TERMS, type FeeTerms } from "../fee.ts";
import { type AllocatorParams, WF_V1_PARAMS } from "../move-economics.ts";
import { balanceRatio } from "../network-rate.ts";
import type { Snapshot } from "../snapshot.ts";
import { TINYBARS_PER_HBAR, type Tinybar } from "../units.ts";
import type { LedgerMessage } from "./messages.ts";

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
