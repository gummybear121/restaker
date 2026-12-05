import type { OracleObservation, OracleRejection, RewardPayout } from "@restaker/core";
import {
  BalancesPageSchema,
  mirrorTimestampSeconds,
  oracleObservations,
  parseMirrorJson,
  periodOf,
  periodStartSeconds,
  RewardsPageSchema,
  singlePeriodPayouts,
} from "@restaker/core";
import type { Mirror } from "@restaker/hedera";
import { fetchAccount } from "@restaker/hedera";
import { z } from "zod";

/**
 * Rate-oracle back-fill runner (Phase 1 task D4 by the V13 fallback). Serial requests with a pause
 * between them, so it stays far under the 40 RPS public-mirror budget (V13 b): one account read, one
 * staking-change lookup, about one rewards page per 100 days and one balance read per usable day.
 *
 * The 365-day run is held until the owner says go. Recorded fixtures exercise it in tests.
 */
export interface RateOracleOptions {
  /** How far back to read payouts. */
  days: number;
  now?: Date;
  /** Pause between balance reads. Default 50 ms (≤ 20 RPS). */
  pauseMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

export interface RateOracleRun {
  accountId: string;
  nodeId: number;
  fromPeriod: number;
  toPeriod: number;
  /** First period trusted to be on nodeId: after the account's last CRYPTOUPDATEACCOUNT, if any. */
  stakedSince: number | undefined;
  payouts: number;
  observations: OracleObservation[];
  rejections: OracleRejection[];
  requests: number;
}

const TransactionsPageSchema = z.object({
  transactions: z.array(z.object({ consensus_timestamp: z.string(), name: z.string(), result: z.string() })),
});

const sleepMs = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export async function runRateOracle(
  mirror: Mirror,
  accountId: string,
  opts: RateOracleOptions,
): Promise<RateOracleRun> {
  const now = opts.now ?? new Date();
  const sleep = opts.sleep ?? sleepMs;
  const toPeriod = periodOf(now.getTime() / 1000);
  const fromPeriod = toPeriod - opts.days;
  let requests = 0;

  const { account } = await fetchAccount(mirror, accountId);
  requests++;
  if (account.staked_node_id === null) throw new Error(`${accountId} is not staked to a node`);
  const nodeId = account.staked_node_id;

  // Any successful CRYPTOUPDATEACCOUNT may have changed the staked node; trust only periods after it.
  const updates = TransactionsPageSchema.parse(
    parseMirrorJson(
      (
        await mirror.get(
          `/api/v1/transactions?account.id=${accountId}&transactiontype=CRYPTOUPDATEACCOUNT&result=success&order=desc&limit=1`,
        )
      ).text,
    ),
  );
  requests++;
  const lastUpdate = updates.transactions[0];
  const stakedSince = lastUpdate
    ? periodOf(mirrorTimestampSeconds(lastUpdate.consensus_timestamp)) + 1
    : undefined;

  const pages = await mirror.getAllPages(
    `/api/v1/accounts/${accountId}/rewards?limit=100&order=asc&timestamp=gte:${periodStartSeconds(fromPeriod)}`,
  );
  requests += pages.length;
  const payouts: RewardPayout[] = pages.flatMap((p) =>
    RewardsPageSchema.parse(parseMirrorJson(p.text)).rewards.map((r) => ({
      timestamp: r.timestamp,
      amount: r.amount,
    })),
  );

  const balances = new Map<number, bigint>();
  for (const p of singlePeriodPayouts(payouts)) {
    if (stakedSince !== undefined && p.period < stakedSince) continue;
    const res = await mirror.get(
      `/api/v1/balances?account.id=${accountId}&timestamp=lte:${periodStartSeconds(p.period)}.000000000`,
    );
    requests++;
    const b = BalancesPageSchema.parse(parseMirrorJson(res.text)).balances.find(
      (x) => x.account === accountId,
    );
    if (b) balances.set(p.period, b.balance);
    await sleep(opts.pauseMs ?? 50);
  }

  const { observations, rejections } = oracleObservations({
    accountId,
    nodeId,
    payouts,
    balanceAtStart: (period) => balances.get(period),
    ...(stakedSince !== undefined ? { stakedSince } : {}),
  });
  return {
    accountId,
    nodeId,
    fromPeriod,
    toPeriod,
    stakedSince,
    payouts: payouts.length,
    observations,
    rejections,
    requests,
  };
}
