import type { LedgerMessage } from "@restaker/core";
import {
  encodeLedgerMessage,
  periodOf,
  periodStartSeconds,
  pnlDailyLedgerMessage,
  pnlForPeriod,
} from "@restaker/core";
import type { Db, EnqueueResult } from "@restaker/db";
import { enqueueLedgerMessage } from "@restaker/db";
import { PeriodNotFinishedError, queueHcsCost, type HcsCostResult } from "./ledger-costs.ts";
import { outboxLedger } from "./weekly-metrics.ts";

/**
 * Daily P&L (build plan Section 4.5, `pnl-daily` at 00:45 "for the day that just ended"; Section 4.3
 * `pnl_daily`: rev, cost, net, cumRev, cumCost). Order matters: the day's HCS cost is queued first so it
 * counts in the day's cost, then P&L is computed with core `pnlForPeriod` over every outbox message
 * (pending ones included: they are the messages the topic will hold), so anyone replaying the topic gets
 * the same figures. The message is timestamped at the period's close, so a re-run produces the identical
 * payload; a late fee or cost after publication makes the re-run a conflict, reported and never rewritten.
 */
export interface PnlDailyDeps {
  queueHcsCost: (period: number, now: Date) => Promise<HcsCostResult>;
  messages: () => Promise<{ messages: LedgerMessage[]; rejected: number }>;
  enqueue: (id: string, payload: string) => Promise<EnqueueResult>;
}

export interface PnlDailyReport {
  period: number;
  hcsCost: HcsCostResult;
  rejected: number;
  rev: bigint;
  cost: bigint;
  net: bigint;
  cumRev: bigint;
  cumCost: bigint;
  result: EnqueueResult;
}

export function dbPnlDailyDeps(db: Db): PnlDailyDeps {
  const ledger = outboxLedger(db);
  return {
    queueHcsCost: (period, now) => queueHcsCost(db, period, now),
    messages: async () => {
      const l = await ledger();
      return { messages: l.messages, rejected: l.rejected.length };
    },
    enqueue: (id, payload) => enqueueLedgerMessage(db, id, payload),
  };
}

/** Publishes `pnl_daily` for `period` (default: yesterday). Throws PeriodNotFinishedError for today or later. */
export async function runPnlDaily(
  deps: PnlDailyDeps,
  opts: { period?: number; now?: Date } = {},
): Promise<PnlDailyReport> {
  const now = opts.now ?? new Date();
  const period = opts.period ?? periodOf(now.getTime() / 1000) - 1;
  if (period >= periodOf(now.getTime() / 1000)) {
    throw new PeriodNotFinishedError(`period ${period} has not ended yet`);
  }
  const hcsCost = await deps.queueHcsCost(period, now);
  const { messages, rejected } = await deps.messages();
  const pnl = pnlForPeriod(messages, period);
  const msg = pnlDailyLedgerMessage(pnl, new Date(periodStartSeconds(period + 1) * 1000));
  const result = await deps.enqueue(msg.id, encodeLedgerMessage(msg));
  return {
    period,
    hcsCost,
    rejected,
    rev: pnl.rev,
    cost: pnl.cost,
    net: pnl.net,
    cumRev: pnl.cumRev,
    cumCost: pnl.cumCost,
    result,
  };
}
