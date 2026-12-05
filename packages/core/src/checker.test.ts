import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { loadSnapshotFixture } from "../test/fixtures.ts";
import { checkAccount } from "./checker.ts";
import { parseMirrorJson } from "./mirror/json.ts";
import { AccountSchema } from "./mirror/schemas.ts";
import { buildSnapshot } from "./snapshot.ts";

const DIR = join(import.meta.dirname, "..", "test", "fixtures", "mainnet", "pd-20792");
const fx = loadSnapshotFixture(20792);
const snap = buildSnapshot(fx.stake, fx.nodePages);
const account = (id: string) =>
  AccountSchema.parse(parseMirrorJson(readFileSync(join(DIR, `account-${id}.json`), "utf8")));

describe("checkAccount on real mainnet accounts (period 20792)", () => {
  it("0.0.10223690 on removed node_id 27: earns 0, loses the full rate, pending reward is phantom", () => {
    const r = checkAccount(account("0.0.10223690"), snap);
    expect(r.segment).toBe("removed");
    expect(r.currentRate).toBe(0n);
    expect(r.stakeHbar).toBe(1_074_882n);
    expect(r.lossPerDay).toBe(1_074_882n * 4967n); // ≈ 53.4 HBAR a day
    expect(r.lossPerYear).toBe(1_074_882n * 4967n * 365n); // ≈ 19,487 HBAR a year
    expect(r.verdict).toBe("move");
    expect(r.switchCost).toBe(0n);
    expect(r.pendingRewardPhantom).toBe(true);
    expect(r.targets.length).toBeGreaterThan(0);
    const fills = r.targets.map((t) => t.fillBps);
    expect(fills).toEqual([...fills].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)));
  });

  it("0.0.10928850 on 0.0.23: over-cap, but at 793.8M it fits no node under β (split needed)", () => {
    const r = checkAccount(account("0.0.10928850"), snap);
    expect(r.segment).toBe("over-cap");
    expect(r.nodeAccountId).toBe("0.0.23");
    expect(r.currentRate).toBe(2401n);
    expect(r.verdict).toBe("move");
    expect(r.targets).toEqual([]);
  });

  it("0.0.800 is not staked to a node", () => {
    const r = checkAccount(account("0.0.800"), snap);
    expect(r.segment).toBe("not-node-staked");
    expect(r.lossPerDay).toBe(0n);
    expect(r.verdict).toBe("no-gain");
  });

  it("flags decline_reward and a 300+ day unpaid stake", () => {
    const a = account("0.0.10223690");
    const roomy = snap.nodes.find((n) => n.stakeRewarded < 300_000_000n * 100_000_000n);
    expect(checkAccount({ ...a, decline_reward: true }, snap).segment).toBe("declined");
    const stale = checkAccount(
      { ...a, staked_node_id: roomy?.nodeId ?? 0, stake_period_start: "1767225600.000000000" },
      snap,
    );
    expect(stale.unpaidDays).toBeGreaterThan(300);
    expect(stale.segment).toBe("stale");
  });
});
