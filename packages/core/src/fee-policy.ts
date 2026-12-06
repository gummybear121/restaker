import type { Dec } from "./decimal.ts";
import { cmp, parseDec } from "./decimal.ts";
import { DEFAULT_FEE_TERMS } from "./fee.ts";
import type { AllocatorParams } from "./move-economics.ts";
import { moveEconomics, WF_V1_PARAMS } from "./move-economics.ts";
import type { RatePerHbar, Tinybar, WholeHbar } from "./units.ts";
import { SECONDS_PER_DAY, TINYBARS_PER_HBAR, wholeHbar } from "./units.ts";

/**
 * Paid-tier fee policy (build plan Section 3.2, Phase 2 tasks F2 and F5): the projected 12-month
 * fee, the $5 floor, the HIP-336 allowance size and the per-pull spend limit. Pure functions;
 * integer tinybar; prices are exact decimals (Dec), never floats.
 */

/** Paid tier is offered only when the projected 12-month fee is at least this many USD. */
export const PAID_TIER_FLOOR_USD: Dec = Object.freeze(parseDec("5"));

/** At most one pull per holder per this many days. */
export const PULL_WINDOW_DAYS = 30;

export interface ProjectionTerms {
  /** Success fee in basis points of extra reward. */
  feeBps: bigint;
  /** Days of gain projected (the 12-month horizon). */
  horizonDays: number;
  /** Supplies forfeitDays (days of reward lost by the move). */
  params: AllocatorParams;
}

export const DEFAULT_PROJECTION_TERMS: Readonly<ProjectionTerms> = Object.freeze({
  feeBps: DEFAULT_FEE_TERMS.feeBps,
  horizonDays: DEFAULT_FEE_TERMS.horizonDays,
  params: WF_V1_PARAMS,
});

export interface FeeProjection {
  stakeHbar: WholeHbar;
  horizonDays: number;
  /** Extra reward per day, tinybar: whole HBAR × (rateNew − rateOld). */
  dailyGain: Tinybar;
  /** dailyGain × horizonDays; may be negative. */
  extra: Tinybar;
  /** Forfeited switch day, netted once as in the first assessFee call. */
  forfeitNet: Tinybar;
  /** max(0, extra − forfeitNet) */
  basis: Tinybar;
  /** floor(basis × feeBps / 10,000) */
  fee: Tinybar;
}

/**
 * Projected fee for a prospective move, assuming the published gap stays constant (as the UI shows it).
 * Same arithmetic as assessFee over horizonDays identical periods with the forfeit netted.
 */
export function projectFee(
  stake: Tinybar,
  rateOld: RatePerHbar,
  rateNew: RatePerHbar,
  terms: ProjectionTerms = DEFAULT_PROJECTION_TERMS,
): FeeProjection {
  if (!Number.isSafeInteger(terms.horizonDays) || terms.horizonDays <= 0)
    throw new RangeError(`horizon must be a positive whole number of days: ${terms.horizonDays}`);
  const { dailyGain, forfeit } = moveEconomics(stake, rateOld, rateNew, terms.params);
  const extra = dailyGain * BigInt(terms.horizonDays);
  const basis = extra - forfeit > 0n ? extra - forfeit : 0n;
  return {
    stakeHbar: wholeHbar(stake),
    horizonDays: terms.horizonDays,
    dailyGain,
    extra,
    forfeitNet: forfeit,
    basis,
    fee: (basis * terms.feeBps) / 10_000n,
  };
}

/** Parses a positive USD-per-HBAR price such as "0.0446" into an exact Dec. */
export function parseUsdPerHbar(s: string): Dec {
  const price = parseDec(s);
  if (price.unscaled <= 0n) throw new RangeError(`price must be positive: ${s}`);
  return price;
}

function pow10(n: number): bigint {
  return 10n ** BigInt(n);
}

/** Exact USD value of a tinybar amount: amount × price / 1e8. */
export function tinybarToUsd(amount: Tinybar, usdPerHbar: Dec): Dec {
  return { unscaled: amount * usdPerHbar.unscaled, scale: usdPerHbar.scale + 8 };
}

/** Smallest tinybar amount worth at least `usd` at `usdPerHbar`: ceil(usd × 1e8 / price). */
export function usdToTinybarCeil(usd: Dec, usdPerHbar: Dec): Tinybar {
  if (usdPerHbar.unscaled <= 0n) throw new RangeError("price must be positive");
  if (usd.unscaled < 0n) throw new RangeError("amount must be non-negative");
  // usd.unscaled·10^−us · 1e8 / (price.unscaled·10^−ps) = usd.unscaled·10^(ps+8) / (price.unscaled·10^us)
  let num = usd.unscaled * TINYBARS_PER_HBAR;
  let den = usdPerHbar.unscaled;
  const shift = usdPerHbar.scale - usd.scale;
  if (shift >= 0) num *= pow10(shift);
  else den *= pow10(-shift);
  return (num + den - 1n) / den;
}

export type Tier = "paid" | "free";
export type TierReason = "meets-floor" | "below-floor" | "no-gain";

export interface TierDecision {
  tier: Tier;
  reason: TierReason;
  projection: FeeProjection;
  /** Projected 12-month fee in USD, exact. */
  feeUsd: Dec;
  floorUsd: Dec;
  /** HIP-336 allowance to show before signing: the projected fee on the paid tier, 0 on the free tier. */
  allowance: Tinybar;
}

/**
 * Section 3.2 fee floor: the paid tier (allowance and fee) is offered only when the projected
 * 12-month fee is worth at least floorUsd at the given HBAR/USD price. Otherwise the free tier.
 */
export function decideTier(
  stake: Tinybar,
  rateOld: RatePerHbar,
  rateNew: RatePerHbar,
  usdPerHbar: Dec,
  floorUsd: Dec = PAID_TIER_FLOOR_USD,
  terms: ProjectionTerms = DEFAULT_PROJECTION_TERMS,
): TierDecision {
  if (usdPerHbar.unscaled <= 0n) throw new RangeError("price must be positive");
  const projection = projectFee(stake, rateOld, rateNew, terms);
  const feeUsd = tinybarToUsd(projection.fee, usdPerHbar);
  const reason: TierReason =
    projection.fee === 0n ? "no-gain" : cmp(feeUsd, floorUsd) >= 0 ? "meets-floor" : "below-floor";
  const tier: Tier = reason === "meets-floor" ? "paid" : "free";
  return {
    tier,
    reason,
    projection,
    feeUsd,
    floorUsd,
    allowance: tier === "paid" ? allowanceFor(projection) : 0n,
  };
}

/** HIP-336 allowance size: exactly the projected 12-month fee, never more (Section 3.2). */
export function allowanceFor(projection: FeeProjection): Tinybar {
  return projection.fee;
}

/**
 * Smallest whole-HBAR stake whose projected 12-month fee reaches floorUsd for this rate pair,
 * or undefined when the move has no positive per-HBAR basis (no gain, or the forfeit outweighs it).
 */
export function paidTierThresholdHbar(
  rateOld: RatePerHbar,
  rateNew: RatePerHbar,
  usdPerHbar: Dec,
  floorUsd: Dec = PAID_TIER_FLOOR_USD,
  terms: ProjectionTerms = DEFAULT_PROJECTION_TERMS,
): WholeHbar | undefined {
  const perHbar = projectFee(TINYBARS_PER_HBAR, rateOld, rateNew, terms);
  const perHbarBasis = perHbar.extra - perHbar.forfeitNet;
  if (perHbarBasis <= 0n) return undefined;
  if (terms.feeBps <= 0n) return undefined;
  // decideTier also needs a non-zero fee, so the target is at least 1 tinybar.
  const floorFee = usdToTinybarCeil(floorUsd, usdPerHbar);
  const minFee = floorFee > 0n ? floorFee : 1n;
  // fee = floor(basis × bps / 10,000) ≥ minFee  ⇔  basis ≥ ceil(minFee × 10,000 / bps)
  const minBasis = (minFee * 10_000n + terms.feeBps - 1n) / terms.feeBps;
  return (minBasis + perHbarBasis - 1n) / perHbarBasis;
}

export interface PullInput {
  /** Fee of this assessment (assessFee().fee). */
  assessed: Tinybar;
  /** Remaining HIP-336 allowance read from the mirror before the pull. */
  remainingAllowance: Tinybar;
  /** Holder's balance read before the pull, if known. */
  balance?: Tinybar;
  /** Unix seconds of this holder's last pull, if any. */
  lastPullAt?: number;
  /** Unix seconds now. */
  now: number;
}

export type PullLimitReason =
  "nothing-assessed" | "pulled-within-window" | "remaining-allowance" | "holder-balance";

export interface PullDecision {
  /** Tinybar the agent may pull now; 0 means no pull. */
  amount: Tinybar;
  /** Every constraint that held the amount below the assessed fee. Empty when the full fee may be pulled. */
  reasons: PullLimitReason[];
  /** Earliest unix second of the next allowed pull, when the window blocks this one. */
  nextPullAt?: number;
}

/**
 * In-code spend-limit policy for one fee pull (Section 3.2, task F5): at most one pull per holder per
 * 30 days, never above the assessed fee, the remaining allowance or the holder's balance.
 */
export function pullLimit(input: PullInput, windowDays: number = PULL_WINDOW_DAYS): PullDecision {
  const { assessed, remainingAllowance, balance, lastPullAt, now } = input;
  if (remainingAllowance < 0n) throw new RangeError("remaining allowance must be non-negative");
  if (balance !== undefined && balance < 0n) throw new RangeError("balance must be non-negative");
  const reasons: PullLimitReason[] = [];
  if (assessed <= 0n) return { amount: 0n, reasons: ["nothing-assessed"] };
  let amount = assessed;
  let nextPullAt: number | undefined;
  if (lastPullAt !== undefined) {
    const next = lastPullAt + windowDays * SECONDS_PER_DAY;
    if (now < next) {
      reasons.push("pulled-within-window");
      amount = 0n;
      nextPullAt = next;
    }
  }
  if (remainingAllowance < assessed) {
    reasons.push("remaining-allowance");
    if (remainingAllowance < amount) amount = remainingAllowance;
  }
  if (balance !== undefined && balance < assessed) {
    reasons.push("holder-balance");
    if (balance < amount) amount = balance;
  }
  return nextPullAt === undefined ? { amount, reasons } : { amount, reasons, nextPullAt };
}
