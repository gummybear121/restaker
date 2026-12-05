import { balanceRatio, formatDec, NetworkStakeSchema, parseMirrorJson } from "@restaker/core";
import type { Db, PeriodRecord, StoreResult } from "@restaker/db";
import { storePeriod } from "@restaker/db";
import { z } from "zod";
import type { FileArchive } from "../archive/file-archive.ts";
import { loadArchivedSnapshot } from "./report.ts";

const NsuSchema = z.object({
  transactions: z.array(z.object({ transaction_id: z.string(), consensus_timestamp: z.string() })),
});

/** Maps one archived period to the database record (Section 4.4). The archive stays the source of truth. */
export function periodRecord(archive: FileArchive, period: number): PeriodRecord {
  const m = archive.manifest(period);
  const read = (name: string) => archive.readFile(period, name);
  const entry = (name: string) => m.files.find((f) => f.file === name);
  const snapshot = loadArchivedSnapshot(archive, period);
  const stakeText = read("network-stake.json");
  const stake = NetworkStakeSchema.parse(parseMirrorJson(stakeText));

  const nsuEntry = entry("nodestakeupdate.json");
  const nsu = nsuEntry
    ? NsuSchema.parse(JSON.parse(read("nodestakeupdate.json"))).transactions[0]
    : undefined;

  const pages = m.files
    .filter((f) => f.role === "snapshot" && /^network-nodes-\d+\.json$/.test(f.file))
    .map((f) => ({
      page: Number(/\d+/.exec(f.file)?.[0]),
      text: read(f.file),
      sha256: f.sha256,
      source: f.source,
    }))
    .sort((a, b) => a.page - b.page);

  return {
    pd: period,
    fromTs: stake.staking_period.from,
    // When the agent saw the new period: the fetch time of the NODESTAKEUPDATE record.
    detectedAt: new Date(nsuEntry?.fetched_at ?? entry("network-stake.json")?.fetched_at ?? 0),
    nodestakeupdateTx: nsu?.transaction_id ?? null,
    digest: m.sha256,
    stake: {
      text: stakeText,
      sha256: entry("network-stake.json")?.sha256 ?? "",
      R: snapshot.previousRate,
      maxTotalReward: snapshot.maxTotalReward,
      unreserved: snapshot.unreservedBalance,
      b: formatDec(balanceRatio(snapshot.unreservedBalance)),
    },
    nodePages: pages,
    nodes: snapshot.nodes.map((n) => ({
      nodeId: n.nodeId,
      accountId: n.accountId,
      description: n.description,
    })),
  };
}

/** Copies every archived period into Postgres. Idempotent; a conflict is reported, never overwritten. */
export async function importArchive(
  archive: FileArchive,
  db: Db,
): Promise<{ period: number; result: StoreResult }[]> {
  const out: { period: number; result: StoreResult }[] = [];
  for (const period of archive.periods()) {
    out.push({ period, result: await storePeriod(db, periodRecord(archive, period)) });
  }
  return out;
}
