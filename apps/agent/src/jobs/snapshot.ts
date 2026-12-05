import type { Snapshot } from "@restaker/core";
import { periodDate, wholeHbar } from "@restaker/core";
import type { ArchivedFile, Mirror } from "@restaker/hedera";
import {
  fetchAccount,
  fetchSnapshot,
  findPeriodRecord,
  nodeStakeUpdatePath,
  sha256Hex,
  STAKING_REWARD_ACCOUNT,
  waitForPeriod,
} from "@restaker/hedera";
import type { FileArchive, WriteStatus } from "../archive/file-archive.ts";

export interface SnapshotSummary {
  period: number;
  date: string;
  digest: string;
  status: WriteStatus;
  nodeStakeUpdate: string;
  nodes: number;
  /** R paid for the previous period. */
  previousRate: string;
  /** T of the previous period, whole HBAR. */
  previousRewardedStakeHbar: string | undefined;
  /** Σ live stake_rewarded at the start of this period, whole HBAR (V10 input). */
  liveRewardedStakeHbar: string;
  unreservedHbar: string;
  /** Nodes whose rewarded stake at the start of this period is over their cap. */
  overCap: { nodeId: number; accountId: string; stakeRewardedHbar: string }[];
  /** Nodes paid below R for the previous period. */
  paidBelowR: { nodeId: number; accountId: string; rate: string }[];
}

export class PeriodNotOpenError extends Error {
  override name = "PeriodNotOpenError";
}

export function summarize(
  s: Snapshot,
  digest: string,
  status: WriteStatus,
  nodeStakeUpdate: string,
): SnapshotSummary {
  return {
    period: s.period,
    date: periodDate(s.period),
    digest,
    status,
    nodeStakeUpdate,
    nodes: s.nodes.length,
    previousRate: s.previousRate.toString(),
    previousRewardedStakeHbar: s.previousRewardedStakeHbar?.toString(),
    liveRewardedStakeHbar: wholeHbar(s.liveRewardedStake).toString(),
    unreservedHbar: wholeHbar(s.unreservedBalance > 0n ? s.unreservedBalance : 0n).toString(),
    overCap: s.nodes
      .filter((n) => n.stakeRewarded > n.maxStake)
      .map((n) => ({
        nodeId: n.nodeId,
        accountId: n.accountId,
        stakeRewardedHbar: wholeHbar(n.stakeRewarded).toString(),
      })),
    paidBelowR: s.nodes
      .filter((n) => n.rewardRateStart < s.previousRate)
      .map((n) => ({ nodeId: n.nodeId, accountId: n.accountId, rate: n.rewardRateStart.toString() })),
  };
}

export interface SnapshotJobDeps {
  mirror: Mirror;
  archive: FileArchive;
}

export interface SnapshotJobOptions {
  period: number;
  /** Poll for the NODESTAKEUPDATE record until this time instead of failing at once. */
  waitUntil?: Date;
  sleep?: (ms: number) => Promise<void>;
  now?: () => Date;
}

/**
 * Daily chain step 1–2 (Section 4.2): confirm the period opened, fetch every page of
 * /network/nodes and /network/stake, archive them content-addressed, then attach the
 * NODESTAKEUPDATE record and a 0.0.800 reading.
 */
export async function runSnapshotJob(
  deps: SnapshotJobDeps,
  opts: SnapshotJobOptions,
): Promise<SnapshotSummary> {
  const { mirror, archive } = deps;
  const record = opts.waitUntil
    ? await waitForPeriod(mirror, opts.period, {
        deadline: opts.waitUntil,
        ...(opts.sleep ? { sleep: opts.sleep } : {}),
        ...(opts.now ? { now: opts.now } : {}),
      })
    : await findPeriodRecord(mirror, opts.period);
  if (!record) throw new PeriodNotOpenError(`period ${opts.period} has no NODESTAKEUPDATE record yet`);

  const raw = await fetchSnapshot(mirror, { expectedPeriod: opts.period });
  const { status } = archive.writeSnapshot(raw.period, raw.sha256, raw.files);

  if (status !== "conflict") {
    const nsu = await mirror.get(nodeStakeUpdatePath(opts.period));
    const nsuFile: ArchivedFile = {
      name: "nodestakeupdate.json",
      url: nsu.url,
      source: nsu.source,
      fetchedAt: nsu.fetchedAt.toISOString(),
      sha256: sha256Hex(nsu.text),
      text: nsu.text,
    };
    archive.attach(raw.period, nsuFile);
    if (
      !archive.manifest(raw.period).files.some((f) => f.file === `account-${STAKING_REWARD_ACCOUNT}.json`)
    ) {
      archive.attach(raw.period, (await fetchAccount(mirror, STAKING_REWARD_ACCOUNT)).file);
    }
  }
  return summarize(raw.snapshot, raw.sha256, status, record.consensusTimestamp);
}
