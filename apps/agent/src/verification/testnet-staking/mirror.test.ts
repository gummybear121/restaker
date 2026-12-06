import { describe, expect, it } from "vitest";
import {
  AccountSchema,
  NetworkNodesPageSchema,
  NetworkStakeSchema,
  parseMirrorJson,
  RewardsPageSchema,
} from "@restaker/core";
import { Mirror, PUBLIC_TESTNET_MIRROR } from "@restaker/hedera";
import { parentRecord, publishedRates, rewardPaidTo, TestnetMirror } from "./mirror.ts";
import { engineReward } from "./predict.ts";
import * as real from "./testnet-fixtures.ts";

function serve(routes: Record<string, { status: number; body: string }>) {
  const seen: string[] = [];
  const fetch: typeof globalThis.fetch = async (input) => {
    const u = new URL(String(input));
    seen.push(`${u.origin}${u.pathname}${u.search}`);
    const r = routes[`${u.pathname}${u.search}`] ?? { status: 404, body: real.NOT_FOUND };
    return new Response(r.body, { status: r.status });
  };
  return {
    mirror: new TestnetMirror(new Mirror([PUBLIC_TESTNET_MIRROR], { fetch, retry: { maxAttempts: 1 } })),
    seen,
  };
}

describe("real testnet records", () => {
  it("reads the payout on a real record: 4,122 tinybar = 9 whole HBAR × node 0's published 458", () => {
    const rec = parentRecord(real.TX_WITH_REWARD);
    if (!rec) throw new Error("no parent record");
    expect(rec.name).toBe("CONSENSUSSUBMITMESSAGE");
    expect(rewardPaidTo(rec, "0.0.11716689")).toBe(4122n);
    expect(rewardPaidTo(rec, "0.0.800")).toBe(0n);
    // The rewards endpoint agrees with the record.
    const rewards = RewardsPageSchema.parse(parseMirrorJson(real.REWARDS_11716689)).rewards;
    expect(rewards).toEqual([
      { account_id: "0.0.11716689", amount: 4122n, timestamp: rec.consensus_timestamp },
    ]);
  });

  it("maps reward_rate_start to the period that just ended, and the engine reproduces the real payout", () => {
    const { nodes } = NetworkNodesPageSchema.parse(parseMirrorJson(real.NODES));
    expect(nodes).toHaveLength(7);
    const rates = publishedRates(nodes);
    expect(rates.find((r) => r.nodeId === 0)).toEqual({ nodeId: 0, period: 20792, rate: 458n });
    // The record above landed in period 20793 (1796515322 s) and pays period 20792 only.
    const paid = engineReward(
      { currentPeriod: 20793, stakePeriodStart: 20791, totalStake: 9_99999999n, nodeId: 0 },
      (node, p) => rates.find((r) => r.nodeId === node && r.period === p)?.rate,
    );
    expect(paid).toEqual({ amount: 4122n, missing: [] });
  });

  it("picks the parent (nonce 0) when the mirror lists a child record first", () => {
    const rec = parentRecord(real.TX_WITH_CHILD);
    expect(rec).toMatchObject({ name: "CRYPTOTRANSFER", nonce: 0n, entity_id: null });
  });

  it("parses charged_tx_fee of a real CryptoUpdate", () => {
    expect(parentRecord(real.TX_CRYPTO_UPDATE)).toMatchObject({
      name: "CRYPTOUPDATEACCOUNT",
      charged_tx_fee: 450249n,
      result: "SUCCESS",
      staking_reward_transfers: [],
    });
  });
});

describe("TestnetMirror", () => {
  it("returns null for a transaction the mirror does not have (real 404 body)", async () => {
    const { mirror, seen } = serve({});
    expect(await mirror.transaction("0.0.2-1796537053-397603256")).toBeNull();
    expect(seen).toEqual([
      "https://testnet.mirrornode.hedera.com/api/v1/transactions/0.0.2-1796537053-397603256",
    ]);
  });

  it("refuses a transaction ID that is not in mirror form", async () => {
    const { mirror } = serve({});
    await expect(mirror.transaction("0.0.2@1796537053.397603256")).rejects.toThrow(/mirror transaction ID/);
  });

  it("reads records, accounts, stake, nodes and the exchange rate, keeping the response text", async () => {
    const { mirror } = serve({
      "/api/v1/transactions/0.0.11716689-1796515318-741654295": { status: 200, body: real.TX_WITH_REWARD },
      "/api/v1/accounts/0.0.11716689?transactions=false": { status: 200, body: real.ACCOUNT_11716689 },
      "/api/v1/network/stake": { status: 200, body: real.STAKE },
      "/api/v1/network/nodes?limit=25": { status: 200, body: real.NODES },
      "/api/v1/network/exchangerate": { status: 200, body: real.EXCHANGE_RATE },
    });
    const tx = await mirror.transaction("0.0.11716689-1796515318-741654295");
    expect(tx?.read.text).toBe(real.TX_WITH_REWARD);
    const { account } = await mirror.account("0.0.11716689");
    expect(account).toEqual(AccountSchema.parse(parseMirrorJson(real.ACCOUNT_11716689)));
    expect(account.staked_node_id).toBe(0);
    const { stake } = await mirror.stake();
    expect(stake).toEqual(NetworkStakeSchema.parse(parseMirrorJson(real.STAKE)));
    expect(stake.staking_period_duration).toBe(1440);
    const { nodes } = await mirror.nodes();
    expect(nodes.map((n) => n.node_id)).toEqual([0, 1, 2, 3, 4, 5, 6]);
    expect((await mirror.exchangeRate()).rate.current_rate).toEqual({
      cent_equivalent: 146585n,
      hbar_equivalent: 30000n,
      expiration_time: 1796540400n,
    });
  });
});
