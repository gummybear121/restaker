import { costLedgerMessage, encodeLedgerMessage, periodOf, periodStartSeconds } from "@restaker/core";
import type { Db, EnqueueResult } from "@restaker/db";
import { enqueueLedgerMessage, hcsCostForPeriod } from "@restaker/db";

/**
 * Daily HCS cost batch (build plan Section 4.3, task F3): one `cost` message per finished period with the
 * sum of the fees actually charged for the ledger messages that reached consensus that day. The message
 * is timestamped at the period's close, not at run time, so a re-run produces the identical payload.
 * A late confirmation after the batch makes the next run a conflict, which is reported, never rewritten.
 */
export type HcsCostResult =
  | { period: number; result: "no-messages" }
  | { period: number; result: EnqueueResult; amount: bigint; messages: number };

export class PeriodNotFinishedError extends Error {
  override name = "PeriodNotFinishedError";
}

export async function queueHcsCost(db: Db, period: number, now: Date = new Date()): Promise<HcsCostResult> {
  if (period >= periodOf(now.getTime() / 1000)) {
    throw new PeriodNotFinishedError(`period ${period} has not ended yet`);
  }
  const { amount, messages } = await hcsCostForPeriod(db, period);
  if (messages === 0) return { period, result: "no-messages" };
  const closedAt = new Date(periodStartSeconds(period + 1) * 1000);
  const msg = costLedgerMessage("hcs", amount, "tinybar", period, closedAt);
  return {
    period,
    result: await enqueueLedgerMessage(db, msg.id, encodeLedgerMessage(msg)),
    amount,
    messages,
  };
}
