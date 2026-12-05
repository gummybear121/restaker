import { NetworkStakeSchema, parseMirrorJson, periodOf, mirrorTimestampSeconds } from "@restaker/core";
import type { ArchivedFile, Mirror } from "@restaker/hedera";
import { fetchAccount, sha256Hex, STAKE_PATH, STAKING_REWARD_ACCOUNT } from "@restaker/hedera";
import type { FileArchive, WriteStatus } from "../archive/file-archive.ts";

/** Measurement M1 runs at 00:30 UTC (build plan Section 4.5 `reserve-monitor`). */
export const RESERVE_OFFSET_S = 30 * 60;

export const M1_ACCOUNT_FILE = `m1-account-${STAKING_REWARD_ACCOUNT}.json`;
export const M1_STAKE_FILE = "m1-network-stake.json";

export interface ReserveReading {
  period: number;
  /** 0.0.800 balance, tinybar. */
  balance: bigint;
  /** Mirror timestamp of that balance. */
  balanceAt: string;
  unreserved: bigint;
  reserved: bigint;
  status: { account: WriteStatus; stake: WriteStatus };
}

/**
 * M1: reads 0.0.800 and /network/stake and attaches both to the period's archive under m1-* names, so
 * the 00:00:20 snapshot files stay untouched. Write-once: a second run the same day is "unchanged" or,
 * if the balance moved, a recorded "conflict" (the first reading wins).
 */
export async function runReserveJob(
  deps: { mirror: Mirror; archive: FileArchive },
  period: number,
): Promise<ReserveReading> {
  if (!deps.archive.has(period)) throw new Error(`period ${period} is not archived yet`);
  const [{ account, file }, stakeRes] = await Promise.all([
    fetchAccount(deps.mirror, STAKING_REWARD_ACCOUNT),
    deps.mirror.get(STAKE_PATH),
  ]);
  const stake = NetworkStakeSchema.parse(parseMirrorJson(stakeRes.text));
  const stakePeriod = periodOf(mirrorTimestampSeconds(stake.staking_period.from));
  if (stakePeriod !== period) throw new Error(`/network/stake is for period ${stakePeriod}, not ${period}`);

  const stakeFile: ArchivedFile = {
    name: M1_STAKE_FILE,
    url: stakeRes.url,
    source: stakeRes.source,
    fetchedAt: stakeRes.fetchedAt.toISOString(),
    sha256: sha256Hex(stakeRes.text),
    text: stakeRes.text,
  };
  return {
    period,
    balance: account.balance.balance,
    balanceAt: account.balance.timestamp,
    unreserved: stake.unreserved_staking_reward_balance,
    reserved: stake.reserved_staking_rewards,
    status: {
      account: deps.archive.attach(period, { ...file, name: M1_ACCOUNT_FILE }),
      stake: deps.archive.attach(period, stakeFile),
    },
  };
}
