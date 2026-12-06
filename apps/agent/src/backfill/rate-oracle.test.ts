import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { Mirror } from "@restaker/hedera";
import { replayRecorded } from "../../test/replay-recorded.ts";
import { runRateOracle } from "./rate-oracle.ts";

// Real mainnet responses for 0.0.10928850 (node 20, 0.0.23), recorded 2026-12-05 21:38 UTC.
const DIR = join(import.meta.dirname, "..", "..", "test", "fixtures", "rate-oracle", "0.0.10928850");
const manifest = JSON.parse(readFileSync(join(DIR, "manifest.json"), "utf8")) as {
  recordedAt: string;
  days: number;
};
const ARCHIVE = join(
  import.meta.dirname,
  "..",
  "..",
  "..",
  "..",
  "packages",
  "core",
  "test",
  "fixtures",
  "mainnet",
  "pd-20792",
);

function run(dir = DIR, accountId = "0.0.10928850", now = manifest.recordedAt, days = manifest.days) {
  const replay = replayRecorded(dir);
  const mirror = new Mirror([{ name: "replay", baseUrl: "https://mainnet-public.mirrornode.hedera.com" }], {
    fetch: replay.fetch,
    retry: { sleep: async () => undefined },
  });
  return {
    result: runRateOracle(mirror, accountId, {
      days,
      now: new Date(now),
      sleep: async () => undefined,
    }),
    log: replay.log,
  };
}

describe("rate-oracle runner on recorded mainnet responses", () => {
  it("reconstructs one exact rate per day for node 20, with nothing rejected", async () => {
    const r = await run().result;
    expect(r).toMatchObject({ nodeId: 20, fromPeriod: 20786, toPeriod: 20792, rejections: [] });
    expect(r.observations.map((o) => [o.period, o.rate])).toEqual([
      [20786, 2404n],
      [20787, 2400n],
      [20788, 2403n],
      [20789, 2403n],
      [20790, 2400n],
      [20791, 2401n],
    ]);
    // Account, one rewards page, and the account's history at the start of 20786..20792.
    expect(r.requests).toBe(9);
  });

  it("golden: the rate for 20791 equals node 20's reward_rate_start in the independently archived pd-20792", async () => {
    const r = await run().result;
    const nodes = JSON.parse(readFileSync(join(ARCHIVE, "network-nodes-1.json"), "utf8")) as {
      nodes: { node_id: number; reward_rate_start: number }[];
    };
    const published = nodes.nodes.find((n) => n.node_id === 20)?.reward_rate_start;
    expect(r.observations.find((o) => o.period === 20791)?.rate).toBe(BigInt(published ?? -1));
  });

  // Real mainnet responses recorded 2026-12-06 for the window 20460..20699 (now = 2026-09-04 00:00 UTC).
  // The 2026-12-06 run attributed both accounts to node 4 by today's staked_node_id and logged 17 conflicts
  // on node 4 between them (e.g. 20670: 5292 vs 4878).
  const NODE4 = join(DIR, "..", "node-4-to-20700");
  const node4 = (accountId: string) => run(join(NODE4, accountId), accountId, "2026-09-04T00:00:00Z", 240);

  it("0.0.1892873 was on node 1 until 2026-08-31: every earlier day is rejected, the first one after is kept", async () => {
    const r = await node4("0.0.1892873").result;
    expect(r).toMatchObject({ nodeId: 4, fromPeriod: 20460, toPeriod: 20700 });
    expect(r.observations.map((o) => [o.period, o.rate])).toEqual([[20698, 5225n]]);
    expect(r.rejections.map((x) => x.period)).toEqual([
      20464, 20670, 20675, 20678, 20681, 20682, 20683, 20684, 20685, 20686, 20687, 20688, 20691, 20692, 20693,
      20694, 20695,
    ]);
    expect(new Set(r.rejections.map((x) => x.reason.replace(/period \d+/, "period p")))).toEqual(
      new Set(["staked to node 1 at the start of period p, not node 4"]),
    );
    // Days on another node cost one history read each, not two.
    expect(r.requests).toBe(21);
  });

  it("0.0.10060577 was on node 3 until 2026-05-27: its 20464 rate (6849) was never node 4's evidence", async () => {
    const r = await node4("0.0.10060577").result;
    expect(r.rejections.map((x) => [x.period, x.reason])).toEqual([
      [20464, "staked to node 3 at the start of period 20464, not node 4"],
      [20467, "staked to node 3 at the start of period 20467, not node 4"],
    ]);
    expect(r.observations.map((o) => [o.period, o.rate])).toEqual([
      [20655, 5306n],
      [20670, 5292n],
      [20675, 5311n],
      [20678, 5282n],
      [20681, 5266n],
      [20682, 5265n],
      [20683, 5270n],
      [20684, 5272n],
      [20685, 5268n],
      [20686, 5264n],
      [20687, 5262n],
      [20688, 5259n],
      [20691, 5247n],
      [20692, 5250n],
      [20695, 5232n],
      [20696, 5230n],
      [20697, 5225n],
    ]);
  });
});
