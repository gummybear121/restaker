import type { Period, RatePerHbar, Tinybar } from "./units.ts";

/** One rewarded period of a client's history, all values from archived snapshots and mirror balances. */
export interface FeePeriod {
  period: Period;
  /** Whole HBAR staked at the start of the period (rewards count whole HBAR only). */
  stakeHbar: bigint;
  /** Published reward_rate_start of the node the client moved to. */
  rateNew: RatePerHbar;
  /** Published reward_rate_start of the node the client left; 0 for a removed node. */
  rateOld: RatePerHbar;
}

export interface FeeTerms {
  /** Success fee in basis points of extra reward: 1,500 = 15% (Section 3.2). */
  feeBps: bigint;
  /** First period of the move's rewarded history (D+1 for a move on D). */
  firstPeriod: Period;
  /** Fee applies to periods before firstPeriod + horizonDays (12 months). */
  horizonDays: number;
}

export const DEFAULT_FEE_TERMS: Readonly<Omit<FeeTerms, "firstPeriod">> = Object.freeze({
  feeBps: 1_500n,
  horizonDays: 365,
});

export interface FeeAssessment {
  periodFrom: Period;
  periodTo: Period;
  /** Σ stake × (rateNew − rateOld) over charged periods; may be negative. */
  extra: Tinybar;
  /** Forfeited switch day netted in this assessment (first assessment only). */
  forfeitNet: Tinybar;
  /** max(0, extra − forfeitNet) */
  basis: Tinybar;
  /** floor(basis × feeBps / 10,000) */
  fee: Tinybar;
  /** Periods dropped because they are outside the 12-month horizon. */
  excluded: Period[];
}

/**
 * Monthly assessment (Section 3.2). The counterfactual is the old node's published rate per period,
 * so if the gap closes (e.g. the 0.0.23 whale leaves) the fee falls to 0 by itself. Never charges
 * a negative basis. Integer tinybar; fee rounds down in the holder's favour.
 */
export function assessFee(
  periods: readonly FeePeriod[],
  terms: FeeTerms,
  forfeitNet: Tinybar = 0n,
): FeeAssessment {
  if (periods.length === 0) throw new Error("nothing to assess");
  if (forfeitNet < 0n) throw new RangeError("forfeit must be non-negative");
  const seen = new Set<number>();
  const horizonEnd = terms.firstPeriod + terms.horizonDays;
  let extra = 0n;
  const excluded: Period[] = [];
  const charged: Period[] = [];
  for (const p of periods) {
    if (seen.has(p.period)) throw new Error(`period ${p.period} listed twice`);
    seen.add(p.period);
    if (p.period < terms.firstPeriod || p.period >= horizonEnd) {
      excluded.push(p.period);
      continue;
    }
    extra += p.stakeHbar * (p.rateNew - p.rateOld);
    charged.push(p.period);
  }
  const basis = extra - forfeitNet > 0n ? extra - forfeitNet : 0n;
  return {
    periodFrom: Math.min(...charged, Infinity),
    periodTo: Math.max(...charged, -Infinity),
    extra,
    forfeitNet,
    basis,
    fee: (basis * terms.feeBps) / 10_000n,
    excluded,
  };
}
