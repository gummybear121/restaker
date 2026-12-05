import { describe, expect, it } from "vitest";
import { loadSnapshotFixture } from "../test/fixtures.ts";
import {
  diffNodeEntries,
  nodeEventExclusions,
  nodeEventsFromArchive,
  rawNodeEntries,
} from "./node-events.ts";

// Real /network/nodes pages of mainnet period 20792 (31 nodes, two pages).
const pages = loadSnapshotFixture(20792).nodePages;
const real = rawNodeEntries(pages);

function entry(m: Map<number, Record<string, unknown>>, id: number): Record<string, unknown> {
  const e = m.get(id);
  if (!e) throw new Error(`node ${id} not in fixture`);
  return e;
}

/** The same real entries with an edit applied: how the next day's archive would differ. */
function edited(edit: (m: Map<number, Record<string, unknown>>) => void) {
  const m = new Map([...real].map(([k, v]) => [k, structuredClone(v)]));
  edit(m);
  return m;
}

describe("node-event watcher (archive diff)", () => {
  it("reads all 31 real nodes from both pages, bigints intact", () => {
    expect(real.size).toBe(31);
    expect(typeof real.get(0)?.["max_stake"]).toBe("bigint");
  });

  it("finds nothing between identical days", () => {
    expect(diffNodeEntries(real, real, 20793)).toEqual([]);
  });

  it("ignores the daily stake, rate and address-book timestamp churn", () => {
    const next = edited((m) => {
      const n = entry(m, 20);
      n["stake_rewarded"] = 1n;
      n["reward_rate_start"] = 4000n;
      n["timestamp"] = { from: "1796515200.000000000", to: null };
    });
    expect(diffNodeEntries(real, next, 20793)).toEqual([]);
  });

  it("reports created, deleted and updated nodes with the identity fields that changed", () => {
    const next = edited((m) => {
      m.delete(5);
      m.set(50, { ...structuredClone(entry(m, 49)), node_id: 50n });
      const n = entry(m, 9);
      n["service_endpoints"] = [];
      n["description"] = "moving soon";
    });
    expect(diffNodeEntries(real, next, 20793)).toEqual([
      { nodeId: 5, period: 20793, kind: "deleted", fields: [] },
      { nodeId: 9, period: 20793, kind: "updated", fields: ["service_endpoints", "description"] },
      { nodeId: 50, period: 20793, kind: "created", fields: [] },
    ]);
  });

  it("diffs only consecutive archived periods", () => {
    const gap = [
      { period: 20790, nodePages: pages },
      { period: 20792, nodePages: pages },
    ];
    expect(nodeEventsFromArchive(gap)).toEqual([]);
  });
});

describe("nodeEventExclusions", () => {
  const events = [
    { nodeId: 9, period: 20780, kind: "updated" as const, fields: ["admin_key"] },
    { nodeId: 9, period: 20790, kind: "updated" as const, fields: ["service_endpoints"] },
    { nodeId: 50, period: 20778, kind: "created" as const, fields: [] },
    { nodeId: 5, period: 20791, kind: "deleted" as const, fields: [] },
  ];

  it("excludes nodes touched within 14 periods, naming the latest change", () => {
    expect(Object.fromEntries(nodeEventExclusions(events, 20792))).toEqual({
      9: "updated (service_endpoints) in period 20790",
    });
  });

  it("keeps a created node out until 14 periods have passed", () => {
    expect(nodeEventExclusions(events, 20791).get(50)).toBe("created in period 20778");
    expect(nodeEventExclusions(events, 20792).has(50)).toBe(false);
  });
});
