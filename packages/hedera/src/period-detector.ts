import { z } from "zod";
import { periodStartSeconds, SECONDS_PER_DAY } from "@restaker/core";
import type { Mirror } from "./mirror/failover.ts";
import { defaultSleep } from "./mirror/retry.ts";

const TransactionsPageSchema = z.object({
  transactions: z.array(
    z.object({
      consensus_timestamp: z.string(),
      name: z.string(),
      result: z.string(),
      transaction_id: z.string(),
    }),
  ),
});

export interface PeriodRecord {
  period: number;
  consensusTimestamp: string;
  transactionId: string;
  source: string;
}

export function nodeStakeUpdatePath(period: number): string {
  const from = periodStartSeconds(period);
  return (
    `/api/v1/transactions?transactiontype=NODESTAKEUPDATE` +
    `&timestamp=gte:${from}&timestamp=lt:${from + SECONDS_PER_DAY}&limit=1&order=asc`
  );
}

/**
 * The NODESTAKEUPDATE record that opened `period`, or undefined if the mirror has not ingested it yet.
 * It is written by the first transaction after 00:00 UTC (live: 0.009–0.147 s after midnight).
 */
export async function findPeriodRecord(mirror: Mirror, period: number): Promise<PeriodRecord | undefined> {
  const res = await mirror.get(nodeStakeUpdatePath(period));
  const page = TransactionsPageSchema.parse(JSON.parse(res.text));
  const tx = page.transactions[0];
  if (!tx) return undefined;
  if (tx.name !== "NODESTAKEUPDATE" || tx.result !== "SUCCESS") {
    throw new Error(`unexpected record for period ${period}: ${tx.name} ${tx.result}`);
  }
  return {
    period,
    consensusTimestamp: tx.consensus_timestamp,
    transactionId: tx.transaction_id,
    source: res.source,
  };
}

export class PeriodNotDetectedError extends Error {
  override name = "PeriodNotDetectedError";
}

export interface WaitOptions {
  /** Poll interval; the plan uses 5 s. */
  pollMs?: number;
  /** Give up (and alert) at this time; the plan alerts at 00:05 UTC. */
  deadline: Date;
  sleep?: (ms: number) => Promise<void>;
  now?: () => Date;
}

/** Polls until the period's NODESTAKEUPDATE record appears on the mirror (Section 3.4, step 1). */
export async function waitForPeriod(
  mirror: Mirror,
  period: number,
  opts: WaitOptions,
): Promise<PeriodRecord> {
  const sleep = opts.sleep ?? defaultSleep;
  const now = opts.now ?? (() => new Date());
  const pollMs = opts.pollMs ?? 5_000;
  for (;;) {
    const record = await findPeriodRecord(mirror, period);
    if (record) return record;
    if (now().getTime() + pollMs > opts.deadline.getTime()) {
      throw new PeriodNotDetectedError(
        `no NODESTAKEUPDATE for period ${period} by ${opts.deadline.toISOString()}`,
      );
    }
    await sleep(pollMs);
  }
}
