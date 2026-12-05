import { readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { describe, expect, it } from "vitest";
import { accountReward } from "../src/account-reward.ts";
import { parseMirrorJson } from "../src/mirror/json.ts";
import { AccountSchema } from "../src/mirror/schemas.ts";
import { buildSnapshot, findNode } from "../src/snapshot.ts";
import { mirrorTimestampSeconds, periodOf } from "../src/units.ts";
import { loadSnapshotFixture } from "./fixtures.ts";

/**
 * Phase 1 exit criterion 4: real payouts reproduced for ≥ 5 accounts that claim daily.
 * For each account, the payout made on 2026-12-05 (period 20792) covers exactly period 20791, so it must
 * equal reward_rate_start (published in snapshot 20792 for 20791) × whole-HBAR stake at the start of 20791.
 * The stake comes independently from the mirror's historical account read at 1796342400 (00:00 UTC
 * 2026-12-04), not from the payout. All inputs are byte-exact mainnet responses.
 */
const DIR = join(import.meta.dirname, "fixtures", "mainnet", "pd-20792");
const read = (name: string) => readFileSync(join(DIR, name), "utf8");
const fx = loadSnapshotFixture(20792);
const snap = buildSnapshot(fx.stake, fx.nodePages);

const RewardsSchema = z.object({
  rewards: z.array(z.object({ account_id: z.string(), amount: z.bigint(), timestamp: z.string() })),
});

const ACCOUNTS = [
  "0.0.29",
  "0.0.21",
  "0.0.5694847",
  "0.0.7974714",
  "0.0.838563",
  "0.0.837380",
  "0.0.10441094",
  "0.0.10088476",
];

describe("payout reproduction on real mainnet accounts (exit criterion 4)", () => {
  it.each(ACCOUNTS)(
    "%s: the 2026-12-05 payout equals published rate × whole-HBAR stake at 2026-12-04 00:00",
    (id) => {
      const before = AccountSchema.parse(parseMirrorJson(read(`payout-${id}-at-20791.json`)));
      const { rewards } = RewardsSchema.parse(parseMirrorJson(read(`payout-${id}-rewards.json`)));
      const [today, yesterday] = rewards;
      if (!today || !yesterday) throw new Error(`${id}: need two payouts`);

      // Daily claimer: paid in 20791 and again in 20792, so the 20792 payout is exactly one period.
      expect(periodOf(mirrorTimestampSeconds(today.timestamp))).toBe(20792);
      expect(periodOf(mirrorTimestampSeconds(yesterday.timestamp))).toBe(20791);

      expect(before.staked_node_id).not.toBeNull();
      expect(before.decline_reward).toBe(false);
      const node = findNode(snap, before.staked_node_id ?? -1);
      if (!node) throw new Error(`${id}: node ${before.staked_node_id} is not in the snapshot`);

      const reward = accountReward({
        currentPeriod: 20792,
        stakePeriodStart: 20790, // rewarded during 20791 ⇒ stake period start is 20791 − 1
        totalStake: before.balance.balance,
        rateFor: (p) => (p === 20791 ? node.rewardRateStart : 0n),
      });
      expect(reward).toBe(today.amount);
    },
  );

  it("covers at least five accounts on at least three different nodes", () => {
    const nodes = new Set(
      ACCOUNTS.map(
        (id) => AccountSchema.parse(parseMirrorJson(read(`payout-${id}-at-20791.json`))).staked_node_id,
      ),
    );
    expect(ACCOUNTS.length).toBeGreaterThanOrEqual(5);
    expect(nodes.size).toBeGreaterThanOrEqual(3);
  });
});
