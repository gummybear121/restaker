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

function run() {
  const replay = replayRecorded(DIR);
  const mirror = new Mirror([{ name: "replay", baseUrl: "https://mainnet-public.mirrornode.hedera.com" }], {
    fetch: replay.fetch,
    retry: { sleep: async () => undefined },
  });
  return {
    result: runRateOracle(mirror, "0.0.10928850", {
      days: manifest.days,
      now: new Date(manifest.recordedAt),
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
});
