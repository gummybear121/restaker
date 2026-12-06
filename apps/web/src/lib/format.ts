/**
 * Display formatting for wire values. Amounts arrive as decimal strings (tinybar, tinybar per HBAR per
 * day, basis points) and stay bigint here: no float ever touches money.
 */
const TINYBAR_PER_HBAR = 100_000_000n;

function group(n: bigint): string {
  return n.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

/** Whole HBAR, rounded down, with thousands separators: "19,487". */
export function hbar(tinybar: string): string {
  const t = BigInt(tinybar);
  return `${t < 0n ? "-" : ""}${group((t < 0n ? -t : t) / TINYBAR_PER_HBAR)}`;
}

/** A whole count with thousands separators: 2962 → "2,962". */
export function count(n: number): string {
  return group(BigInt(n));
}

/** Basis points as a percentage with two decimals: "100.84%". */
export function percentBps(bps: bigint | string): string {
  const b = BigInt(bps);
  return `${b / 100n}.${(b % 100n).toString().padStart(2, "0")}%`;
}

/** A daily rate in tinybar per HBAR as an APR, rounded down: 4967 → "1.81%". */
export function apr(rate: string): string {
  return percentBps((BigInt(rate) * 365n * 10_000n) / TINYBAR_PER_HBAR);
}

export const SEGMENT_TEXT: Record<string, { title: string; good: boolean }> = {
  removed: { title: "Staked to a node that no longer exists: earning nothing", good: false },
  "over-cap": { title: "Staked to a node over its cap: earning a diluted rate", good: false },
  stale: { title: "Rewards unpaid for more than 300 days: at risk of the 365-day forfeit", good: false },
  watch: { title: "Earning the full rate, but the node is close to its cap", good: true },
  declined: { title: "Staking rewards are declined on this account", good: true },
  "not-node-staked": { title: "Not staked to a node", good: true },
  fine: { title: "Earning the full rate", good: true },
};

export const ACCOUNT_ID = /^0\.0\.[1-9]\d{0,18}$/;
