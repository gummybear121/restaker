import type { AccountAtStart, OracleObservation, OracleRejection, RewardPayout } from "@restaker/core";
import {
  AccountSchema,
  accountAtStart,
  mirrorTimestampSeconds,
  oracleObservations,
  parseMirrorJson,
  periodOf,
  periodStartSeconds,
  RewardsPageSchema,
  singlePeriodPayouts,
} from "@restaker/core";
import type { Mirror } from "@restaker/hedera";
import { AllSourcesFailedError, fetchAccount, MirrorHttpError } from "@restaker/hedera";

/**
 * Rate-oracle back-fill runner (Phase 1 task D4 by the V13 fallback). Serial requests with a pause
 * between them, so it stays far under the 40 RPS public-mirror budget (V13 b): one account read, about
 * one rewards page per 100 days, and one read of the account's history per period boundary it needs
 * (the start of p and of p + 1 for each single-period payout; consecutive days share them).
 *
 * The history read gives the stake and the node at once, so no separate balance read or
 * CRYPTOUPDATEACCOUNT search is made (core oracleObservations says why that search is not trusted).
 */
export interface RateOracleOptions {
  /** How far back to read payouts. */
  days: number;
  now?: Date;
  /** Pause between history reads. Default 50 ms (≤ 20 RPS). */
  pauseMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

export interface RateOracleRun {
  accountId: string;
  /** The node the account is staked to now; observations are for this node only. */
  nodeId: number;
  fromPeriod: number;
  toPeriod: number;
  payouts: number;
  observations: OracleObservation[];
  rejections: OracleRejection[];
  requests: number;
}

const sleepMs = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

const isNotFound = (e: unknown): boolean =>
  e instanceof AllSourcesFailedError &&
  e.errors.every((x) => x.error instanceof MirrorHttpError && x.error.status === 404);

/** The account at 00:00 UTC of `period`; undefined if the mirror has no such account then (404). */
async function readAccountAtStart(
  mirror: Mirror,
  accountId: string,
  period: number,
): Promise<AccountAtStart | undefined> {
  try {
    const res = await mirror.get(
      `/api/v1/accounts/${accountId}?transactions=false&timestamp=lte:${periodStartSeconds(period)}.000000000`,
    );
    const account = AccountSchema.parse(parseMirrorJson(res.text));
    if (account.account !== accountId)
      throw new Error(`asked for ${accountId}, mirror answered ${account.account}`);
    return accountAtStart(account);
  } catch (e) {
    if (isNotFound(e)) return undefined;
    throw e;
  }
}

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

  const pages = await mirror.getAllPages(
    `/api/v1/accounts/${accountId}/rewards?limit=100&order=asc&timestamp=gte:${periodStartSeconds(fromPeriod)}`,
  );
  requests += pages.length;
  // Payouts after the window would pay periods past it; drop them so a past `now` reads nothing later.
  const payouts: RewardPayout[] = pages
    .flatMap((p) => RewardsPageSchema.parse(parseMirrorJson(p.text)).rewards)
    .map((r) => ({ timestamp: r.timestamp, amount: r.amount }))
    .filter((r) => mirrorTimestampSeconds(r.timestamp) < periodStartSeconds(toPeriod + 1));

  // Read the start of p, and the start of p + 1 only if p was on the node (saves reads on long stretches
  // spent elsewhere). Ascending, so consecutive days reuse the shared boundary.
  const history = new Map<number, AccountAtStart | undefined>();
  const read = async (period: number) => {
    if (history.has(period)) return history.get(period);
    const at = await readAccountAtStart(mirror, accountId, period);
    requests++;
    history.set(period, at);
    await sleep(opts.pauseMs ?? 50);
    return at;
  };
  for (const p of singlePeriodPayouts(payouts)) {
    if (p.period < fromPeriod || p.period >= toPeriod) continue;
    const start = await read(p.period);
    if (start?.stakedNodeId === nodeId) await read(p.period + 1);
  }

  const { observations, rejections } = oracleObservations({
    accountId,
    nodeId,
    payouts,
    accountAtStart: (period) => history.get(period),
  });
  return {
    accountId,
    nodeId,
    fromPeriod,
    toPeriod,
    payouts: payouts.length,
    observations: observations.filter((o) => o.period >= fromPeriod && o.period < toPeriod),
    rejections: rejections.filter((x) => x.period >= fromPeriod && x.period < toPeriod),
    requests,
  };
}
