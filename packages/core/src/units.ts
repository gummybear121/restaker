/**
 * Units. Every amount is integer tinybar held in a bigint. Floats never touch money.
 *
 * Hedera's HBARS_TO_TINYBARS is 100,000,000. Staking rewards count whole HBAR only:
 * the consensus node divides tinybar stake by 1e8 with integer division before
 * multiplying by a tinybar-per-HBAR rate (StakingRewardsApi.rewardFor).
 */

/** Integer tinybar. */
export type Tinybar = bigint;
/** Integer whole HBAR (tinybar / 1e8, truncated). */
export type WholeHbar = bigint;
/** Reward rate in tinybar per whole HBAR per staking period. */
export type RatePerHbar = bigint;
/** Staking period number: UTC epoch day for the 1440-minute mainnet period. */
export type Period = number;

export const TINYBARS_PER_HBAR = 100_000_000n;
export const SECONDS_PER_DAY = 86_400;

/** Whole HBAR in a tinybar amount, truncated as the consensus node does (2.5 HBAR earns as 2). */
export function wholeHbar(amount: Tinybar): WholeHbar {
  if (amount < 0n) throw new RangeError(`negative stake: ${amount}`);
  return amount / TINYBARS_PER_HBAR;
}

export function hbarToTinybar(hbar: bigint): Tinybar {
  return hbar * TINYBARS_PER_HBAR;
}

/** Exact decimal string for a tinybar amount, e.g. 123456789n → "1.23456789". */
export function formatHbar(amount: Tinybar): string {
  const negative = amount < 0n;
  const abs = negative ? -amount : amount;
  const whole = abs / TINYBARS_PER_HBAR;
  const frac = (abs % TINYBARS_PER_HBAR).toString().padStart(8, "0");
  return `${negative ? "-" : ""}${whole}.${frac}`;
}

/**
 * Parses a mirror-node timestamp ("seconds.nanoseconds") into whole seconds.
 * Throws on anything else, so a schema change upstream fails loudly.
 */
export function mirrorTimestampSeconds(ts: string): number {
  const m = /^(\d+)\.(\d{9})$/.exec(ts);
  if (!m?.[1]) throw new Error(`not a mirror timestamp: ${ts}`);
  const seconds = Number(m[1]);
  if (!Number.isSafeInteger(seconds)) throw new RangeError(`timestamp out of range: ${ts}`);
  return seconds;
}

/** UTC epoch day of a unix time in seconds. 2026-12-05 00:00 UTC is period 20792. */
export function periodOf(unixSeconds: number): Period {
  return Math.floor(unixSeconds / SECONDS_PER_DAY);
}

/** Unix seconds at 00:00 UTC of a period. */
export function periodStartSeconds(period: Period): number {
  return period * SECONDS_PER_DAY;
}

/** ISO date (YYYY-MM-DD) of a period. */
export function periodDate(period: Period): string {
  return new Date(periodStartSeconds(period) * 1000).toISOString().slice(0, 10);
}
