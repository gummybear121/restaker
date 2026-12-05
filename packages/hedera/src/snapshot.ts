import { createHash } from "node:crypto";
import type { Snapshot } from "@restaker/core";
import { buildSnapshot, SnapshotError } from "@restaker/core";
import type { MirrorResponse } from "./mirror/client.ts";
import type { Mirror } from "./mirror/failover.ts";

export const STAKE_PATH = "/api/v1/network/stake";
export const NODES_FIRST_PATH = "/api/v1/network/nodes?limit=25";

export interface ArchivedFile {
  /** File name in the archive, e.g. network-nodes-2.json */
  name: string;
  url: string;
  source: string;
  fetchedAt: string;
  sha256: string;
  text: string;
}

export interface RawSnapshot {
  period: number;
  /** sha256 over the ordered "name:sha256" lines of every file; anchored on HCS. */
  sha256: string;
  files: ArchivedFile[];
  snapshot: Snapshot;
}

export function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/** Content address of a snapshot: independent of fetch times and source, dependent on every byte. */
export function snapshotDigest(files: readonly Pick<ArchivedFile, "name" | "sha256">[]): string {
  return sha256Hex(files.map((f) => `${f.name}:${f.sha256}\n`).join(""));
}

function archived(name: string, r: MirrorResponse): ArchivedFile {
  return {
    name,
    url: r.url,
    source: r.source,
    fetchedAt: r.fetchedAt.toISOString(),
    sha256: sha256Hex(r.text),
    text: r.text,
  };
}

export class WrongPeriodError extends Error {
  override name = "WrongPeriodError";
}

/**
 * Fetches /network/stake and every /network/nodes page and validates them as one snapshot.
 * If the reads straddle a period boundary, buildSnapshot rejects the mix and the fetch runs once more.
 * With expectedPeriod set, a snapshot for any other period is refused (the engine never serves a
 * recommendation from a snapshot whose staking_period.from is not today; Section 3.4).
 */
export async function fetchSnapshot(
  mirror: Mirror,
  opts: { expectedPeriod?: number } = {},
): Promise<RawSnapshot> {
  for (let attempt = 1; ; attempt++) {
    const stake = await mirror.get(STAKE_PATH);
    const pages = await mirror.getAllPages(NODES_FIRST_PATH);
    let snapshot: Snapshot;
    try {
      snapshot = buildSnapshot(
        stake.text,
        pages.map((p) => p.text),
      );
    } catch (e) {
      if (attempt < 2 && e instanceof SnapshotError && /is for period/.test(e.message)) continue;
      throw e;
    }
    if (opts.expectedPeriod !== undefined && snapshot.period !== opts.expectedPeriod) {
      throw new WrongPeriodError(`mirror serves period ${snapshot.period}, expected ${opts.expectedPeriod}`);
    }
    const files = [
      archived("network-stake.json", stake),
      ...pages.map((p, i) => archived(`network-nodes-${i + 1}.json`, p)),
    ];
    return { period: snapshot.period, sha256: snapshotDigest(files), files, snapshot };
  }
}
