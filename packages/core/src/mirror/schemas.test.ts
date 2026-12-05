import { describe, expect, it } from "vitest";
import { loadSnapshotFixture } from "../../test/fixtures.ts";
import { parseMirrorJson } from "./json.ts";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { AccountSchema, NetworkNodesPageSchema, NetworkStakeSchema } from "./schemas.ts";

const account = (id: string) =>
  AccountSchema.parse(
    parseMirrorJson(
      readFileSync(
        join(
          import.meta.dirname,
          "..",
          "..",
          "test",
          "fixtures",
          "mainnet",
          "pd-20792",
          `account-${id}.json`,
        ),
        "utf8",
      ),
    ),
  );

describe("AccountSchema on real mainnet accounts (fetched during period 20792)", () => {
  it("reads 0.0.800, the staking reward account", () => {
    const a = account("0.0.800");
    expect(a.balance.balance).toBe(11897838961357329n);
    expect(a.staked_node_id).toBeNull();
  });

  it("reads 0.0.10928850, staked to node_id 20 (0.0.23) since 2026-12-04", () => {
    const a = account("0.0.10928850");
    expect(a.staked_node_id).toBe(20);
    expect(a.stake_period_start).toBe("1796342400.000000000");
    expect(a.decline_reward).toBe(false);
  });

  it("reads 0.0.10223690, staked to removed node_id 27 with a phantom pending reward", () => {
    const a = account("0.0.10223690");
    expect(a.staked_node_id).toBe(27);
    expect(a.pending_reward).toBe(37031702284n);
  });
});

const fx = loadSnapshotFixture(20792);

describe("NetworkStakeSchema on real mainnet data (period 20792)", () => {
  const stake = NetworkStakeSchema.parse(parseMirrorJson(fx.stake));

  it("parses the published rate and totals exactly", () => {
    expect(stake.max_staking_reward_rate_per_hbar).toBe(4967n);
    expect(stake.max_total_reward).toBe(44516938271107n);
    expect(stake.stake_total).toBe(1349061659100000000n);
    expect(stake.unreserved_staking_reward_balance).toBe(9791158348215106n);
    expect(stake.staking_period.from).toBe("1796428800.000000000");
    expect(stake.staking_period_duration).toBe(1440);
  });
});

describe("NetworkNodesPageSchema on real mainnet data (period 20792)", () => {
  const pages = fx.nodePages.map((p) => NetworkNodesPageSchema.parse(parseMirrorJson(p)));
  const nodes = pages.flatMap((p) => p.nodes);

  it("covers 31 live node_ids across 2 pages, last page has no next link", () => {
    expect(pages).toHaveLength(2);
    expect(nodes).toHaveLength(31);
    expect(pages.at(-1)?.links.next).toBeNull();
  });

  it("keys 0.0.23 as node_id 20 (build plan node ID warning)", () => {
    const n = nodes.find((x) => x.node_account_id === "0.0.23");
    expect(n?.node_id).toBe(20);
    expect(n?.reward_rate_start).toBe(2401n);
    expect(n?.stake_rewarded).toBe(93066269900000000n);
  });

  it("rejects a page whose amounts lost precision (a number instead of a bigint)", () => {
    const lossy = JSON.parse(fx.nodePages[0] ?? "") as unknown;
    expect(NetworkNodesPageSchema.safeParse(lossy).success).toBe(false);
  });
});
