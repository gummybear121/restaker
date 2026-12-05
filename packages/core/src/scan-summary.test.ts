import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { loadSnapshotFixture } from "../test/fixtures.ts";
import { checkAccount } from "./checker.ts";
import { parseMirrorJson } from "./mirror/json.ts";
import { AccountSchema } from "./mirror/schemas.ts";
import { ScanAccumulator } from "./scan-summary.ts";
import { buildSnapshot } from "./snapshot.ts";

const DIR = join(import.meta.dirname, "..", "test", "fixtures", "mainnet", "pd-20792");
const fx = loadSnapshotFixture(20792);
const snap = buildSnapshot(fx.stake, fx.nodePages);
const account = (id: string) =>
  AccountSchema.parse(parseMirrorJson(readFileSync(join(DIR, `account-${id}.json`), "utf8")));
const crawlPage = (n: number) =>
  AccountSchema.array().parse(
    (parseMirrorJson(readFileSync(join(DIR, `crawl-10k-page${n}.json`), "utf8")) as { accounts: unknown })
      .accounts,
  );

describe("ScanAccumulator on real mainnet accounts (period 20792)", () => {
  const removed = checkAccount(account("0.0.10223690"), snap); // node_id 27, removed
  const overCap = checkAccount(account("0.0.10928850"), snap); // 0.0.23
  const crawled = [...crawlPage(1), ...crawlPage(2)].map((a) => checkAccount(a, snap));

  it("totals each segment exactly and lists removed node IDs with their stake", () => {
    const acc = new ScanAccumulator(20792);
    // A second, smaller account on the same removed node, and one on another removed node
    const r27b = { ...removed, stakeHbar: 10_000n, lossPerYear: 10_000n * 4967n * 365n };
    const r3 = { ...removed, stakedNodeId: 3, stakeHbar: 2_000_000n, lossPerYear: 1n };
    for (const r of [removed, r27b, r3, overCap, ...crawled]) acc.add(r);
    const s = acc.summary();

    expect(s.accounts).toBe(14);
    expect(s.segments.removed).toEqual({
      accounts: 3,
      stakeHbar: 1_074_882n + 10_000n + 2_000_000n,
      lossPerYear: removed.lossPerYear + r27b.lossPerYear + 1n,
    });
    expect(s.segments["over-cap"]).toEqual({
      accounts: 1,
      stakeHbar: overCap.stakeHbar,
      lossPerYear: overCap.lossPerYear,
    });
    // The ten crawled system accounts are not node-staked: counted, no loss
    expect(s.segments["not-node-staked"].accounts).toBe(10);
    expect(s.segments["not-node-staked"].lossPerYear).toBe(0n);
    expect(s.segments.fine).toEqual({ accounts: 0, stakeHbar: 0n, lossPerYear: 0n });
    // Largest removed stake first
    expect(s.removedNodes.map((n) => [n.nodeId, n.accounts, n.stakeHbar])).toEqual([
      [3, 1, 2_000_000n],
      [27, 2, 1_084_882n],
    ]);
    const total = Object.values(s.segments).reduce((n, t) => n + t.accounts, 0);
    expect(total).toBe(s.accounts);
  });

  it("refuses a result from another period", () => {
    expect(() => new ScanAccumulator(20791).add(removed)).toThrow(RangeError);
  });

  it("returns copies: adding after summary() does not change an earlier summary", () => {
    const acc = new ScanAccumulator(20792);
    acc.add(removed);
    const first = acc.summary();
    acc.add(removed);
    expect(first.segments.removed.accounts).toBe(1);
    expect(acc.summary().segments.removed.accounts).toBe(2);
  });
});
