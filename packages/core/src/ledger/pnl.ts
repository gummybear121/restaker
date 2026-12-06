import type { LedgerMessage } from "./messages.ts";

/**
 * The daily P&L (`pnl_daily`, build plan Section 4.3), computed from ledger messages alone so the
 * public `/ledger` replay can recompute and check every published figure. Integer tinybar (bigint).
 *
 * For period `pd`, counting each message `id` once (the first occurrence wins, as on the topic):
 * - feesCollected = Σ `fee_collected.fee` with that pd.
 * - refunds       = Σ `correction.amt` with that pd (refunds of wrongly pulled fees).
 * - rev           = feesCollected − refunds. Revenue is only fees actually pulled.
 * - cost          = Σ `cost.amt` with that pd and `cur: "tinybar"`. Costs in USD micros are summed
 *                   apart (`costs.usdMicros`) and never converted: the topic carries no exchange rate.
 * - net           = rev − cost.
 * - capital       = Σ `capital.amt` with that pd: builder funding, reported but never revenue.
 * - cumRev, cumCost = rev and cost summed over every period ≤ pd.
 * `fee_assessed` is not revenue (nothing has moved yet); `pnl_daily` messages are ignored.
 */

type CostKind = Extract<LedgerMessage, { t: "cost" }>["kind"];

export interface CostAmount {
  tinybar: bigint;
  usdMicros: bigint;
}

export interface PnlDaily {
  pd: number;
  feesCollected: bigint;
  refunds: bigint;
  rev: bigint;
  /** Tinybar costs: what `pnl_daily.cost` publishes. */
  cost: bigint;
  costs: CostAmount & { byKind: Partial<Record<CostKind, CostAmount>> };
  /** Builder funding in the period. Excluded from rev and net. */
  capital: bigint;
  net: bigint;
  cumRev: bigint;
  cumCost: bigint;
}

interface Sums {
  feesCollected: bigint;
  refunds: bigint;
  capital: bigint;
  costs: CostAmount & { byKind: Partial<Record<CostKind, CostAmount>> };
}

const empty = (): Sums => ({
  feesCollected: 0n,
  refunds: 0n,
  capital: 0n,
  costs: { tinybar: 0n, usdMicros: 0n, byKind: {} },
});

function add(s: Sums, m: LedgerMessage): void {
  switch (m.t) {
    case "fee_collected":
      s.feesCollected += BigInt(m.fee);
      return;
    case "correction":
      if (m.amt !== undefined) s.refunds += BigInt(m.amt);
      return;
    case "capital":
      s.capital += BigInt(m.amt);
      return;
    case "cost": {
      const amt = BigInt(m.amt);
      const kind = s.costs.byKind[m.kind] ?? { tinybar: 0n, usdMicros: 0n };
      if (m.cur === "tinybar") {
        s.costs.tinybar += amt;
        kind.tinybar += amt;
      } else {
        s.costs.usdMicros += amt;
        kind.usdMicros += amt;
      }
      s.costs.byKind[m.kind] = kind;
      return;
    }
    default:
      return;
  }
}

/** The P&L of period `pd` from ledger messages alone (any order; repeats of an id count once). */
export function pnlForPeriod(messages: readonly LedgerMessage[], pd: number): PnlDaily {
  const seen = new Set<string>();
  const day = empty();
  let cumRev = 0n;
  let cumCost = 0n;
  for (const m of messages) {
    if (seen.has(m.id)) continue;
    seen.add(m.id);
    if (m.pd > pd) continue;
    const s = m.pd === pd ? day : empty();
    add(s, m);
    cumRev += s === day ? 0n : s.feesCollected - s.refunds;
    cumCost += s === day ? 0n : s.costs.tinybar;
  }
  const rev = day.feesCollected - day.refunds;
  const cost = day.costs.tinybar;
  return {
    pd,
    feesCollected: day.feesCollected,
    refunds: day.refunds,
    rev,
    cost,
    costs: day.costs,
    capital: day.capital,
    net: rev - cost,
    cumRev: cumRev + rev,
    cumCost: cumCost + cost,
  };
}

/**
 * The `pnl_daily` message for a computed P&L, id `pnl_daily:<pd>`. Pass the period's close as `at`
 * (00:00 UTC of pd + 1), not the run time, so a re-run produces the identical payload.
 */
export function pnlDailyLedgerMessage(pnl: PnlDaily, at: Date): Extract<LedgerMessage, { t: "pnl_daily" }> {
  return {
    p: "restaker",
    v: 1,
    t: "pnl_daily",
    id: `pnl_daily:${pnl.pd}`,
    pd: pnl.pd,
    ts: at.toISOString(),
    rev: pnl.rev.toString(),
    cost: pnl.cost.toString(),
    net: pnl.net.toString(),
    cumRev: pnl.cumRev.toString(),
    cumCost: pnl.cumCost.toString(),
  };
}
