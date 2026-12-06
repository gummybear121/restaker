import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parseMirrorJson } from "./mirror/json.ts";
import type { AccountAtStart, OracleObservation } from "./rate-oracle.ts";
import {
  accountAtStart,
  mergeOracleRates,
  oracleObservations,
  rateFromPayout,
  RewardsPageSchema,
  singlePeriodPayouts,
} from "./rate-oracle.ts";

// Real: the last five staking payouts of 0.0.10928850 (on node 20, 0.0.23), archived 2026-12-05.
const DIR = join(import.meta.dirname, "..", "test", "fixtures", "mainnet", "pd-20792");
const payouts = RewardsPageSchema.parse(
  parseMirrorJson(readFileSync(join(DIR, "rewards-0.0.10928850.json"), "utf8")),
).rewards.map((r) => ({ timestamp: r.timestamp, amount: r.amount }));
// Real mirror balances of 0.0.10928850 (read 2026-12-05): at 2026-12-04 00:00 UTC, and after that day's payout.
const BALANCE_START_20791 = 79_065_230_519_375_127n;
const BALANCE_AFTER_PAYOUT = 79_067_128_548_947_928n;

describe("rate oracle", () => {
  it("a daily payout pays the period before it, alone", () => {
    const single = singlePeriodPayouts(payouts);
    expect(single.map((p) => p.period)).toEqual([20788, 20789, 20790, 20791]);
    expect(single.at(-1)).toMatchObject({ period: 20791, amount: 1_898_356_184_305n });
  });

  it("the 2026-12-05 payout over whole HBAR at the start of 20791 is exactly 2401, node 20's published rate", () => {
    expect(rateFromPayout(1_898_356_184_305n, BALANCE_START_20791)).toEqual({ ok: true, rate: 2401n });
  });

  it("rejects instead of rounding when the stake is wrong", () => {
    expect(rateFromPayout(1_898_356_184_305n, BALANCE_AFTER_PAYOUT)).toEqual({
      ok: false,
      reason: "not-exact",
    });
    expect(rateFromPayout(1n, 99_999_999n)).toEqual({ ok: false, reason: "no-stake" });
    expect(rateFromPayout(6_850n * 10n, 10n * 100_000_000n)).toEqual({ ok: false, reason: "above-max-rate" });
  });

  it("skips multi-period payouts", () => {
    // Without the 12-04 payout, the 12-05 one pays two periods and is skipped; 12-02 → 12-03 pays 20789.
    const gap = [payouts[0], payouts[2], payouts[3]].filter((p) => p !== undefined);
    expect(singlePeriodPayouts(gap).map((p) => p.period)).toEqual([20789]);
  });

  it("uses a day only if the account's history shows the node at both ends and a one-period stake period", () => {
    const at = (
      nodeId: number | null,
      stakePeriodStart: number,
      balance = BALANCE_START_20791,
    ): AccountAtStart => ({
      balance,
      stakedNodeId: nodeId,
      declineReward: false,
      stakePeriodStart,
    });
    const history = new Map<number, AccountAtStart>([
      [20788, at(3, 20786)], // on another node then: rejected whatever it divides to
      [20789, at(20, 20787)],
      [20790, at(20, 20787, BALANCE_AFTER_PAYOUT)], // the network did not reward it in 20789: not one period
      [20791, at(20, 20789)],
      [20792, at(20, 20790)],
    ]);
    const r = oracleObservations({
      accountId: "0.0.10928850",
      nodeId: 20,
      payouts,
      accountAtStart: (p) => history.get(p),
    });
    expect(r.observations.map((o) => [o.period, o.rate, o.stakeHbar])).toEqual([
      [20791, 2401n, 790_652_305n],
    ]);
    expect(r.rejections.map((x) => [x.period, x.reason])).toEqual([
      [20788, "staked to node 3 at the start of period 20788, not node 20"],
      [
        20789,
        "not a single-period payout: stake_period_start at the start of period 20790 is 20787, not 20788",
      ],
      [20790, "not-exact"],
    ]);
  });

  it("rejects a day when the node changed by the end of it, rewards were declined, or the history is missing", () => {
    const base: AccountAtStart = {
      balance: BALANCE_START_20791,
      stakedNodeId: 20,
      declineReward: false,
      stakePeriodStart: 20790,
    };
    const run = (start: AccountAtStart | undefined, end: AccountAtStart | undefined) =>
      oracleObservations({
        accountId: "0.0.10928850",
        nodeId: 20,
        payouts,
        accountAtStart: (p) => (p === 20791 ? start : p === 20792 ? end : undefined),
      })
        .rejections.filter((x) => x.period === 20791)
        .map((x) => x.reason);
    expect(run(base, { ...base, stakedNodeId: null })).toEqual([
      "not staked to a node at the start of period 20792, not node 20",
    ]);
    expect(run({ ...base, declineReward: true }, base)).toEqual([
      "declined rewards at the start of period 20791",
    ]);
    expect(run(base, undefined)).toEqual(["account at the start of period 20792 unknown"]);
    expect(run(undefined, base)).toEqual(["account at the start of period 20791 unknown"]);
    expect(run(base, base)).toEqual([]);
  });

  it("real case: 0.0.1892873, on node 4 since 2026-08-31, divides exactly at node 1's rate for 20464", () => {
    // Mainnet, read 2026-12-06: its payouts in 20464 and 20465, and its history at the start of each.
    const paid = [
      { timestamp: "1768143154.210132000", amount: 5_541_550_597_928n },
      { timestamp: "1768200498.683551000", amount: 73_605_453_760n },
    ];
    const history = new Map<number, AccountAtStart>([
      [
        20464,
        { balance: 2_000_148_265_499_499n, stakedNodeId: 1, declineReward: false, stakePeriodStart: 20360 },
      ],
      [
        20465,
        { balance: 2_005_689_816_109_428n, stakedNodeId: 1, declineReward: false, stakePeriodStart: 20463 },
      ],
    ]);
    const asNode = (nodeId: number) =>
      oracleObservations({
        accountId: "0.0.1892873",
        nodeId,
        payouts: paid,
        accountAtStart: (p) => history.get(p),
      });
    // The old rule took today's node (4) and recorded 3680 against node 4's true 6849: a conflict.
    expect(asNode(4).observations).toEqual([]);
    expect(asNode(4).rejections.map((x) => x.reason)).toEqual([
      "staked to node 1 at the start of period 20464, not node 4",
    ]);
    // Read as what it was, it is a good oracle: 3680 is node 1's rate that day (0.0.7547163 agrees).
    expect(asNode(1).observations.map((o) => [o.period, o.rate, o.stakeHbar])).toEqual([
      [20464, 3680n, 20_001_482n],
    ]);
  });

  it("reads the account history fields the mirror serves", () => {
    expect(
      accountAtStart({
        account: "0.0.1892873",
        balance: { balance: 2_000_148_265_499_499n, timestamp: "1768089317.680244000" },
        deleted: false,
        decline_reward: false,
        pending_reward: 0n,
        staked_node_id: 1,
        staked_account_id: null,
        stake_period_start: "1759104000.000000000",
      }),
    ).toEqual({
      balance: 2_000_148_265_499_499n,
      stakedNodeId: 1,
      declineReward: false,
      stakePeriodStart: 20360,
    });
  });

  it("drops a node-period on which two oracles disagree", () => {
    const o = (accountId: string, rate: bigint, period = 20791): OracleObservation => ({
      accountId,
      nodeId: 20,
      period,
      rate,
      stakeHbar: 1n,
      amount: rate,
      payoutTimestamp: "0.000000000",
    });
    const m = mergeOracleRates([o("a", 2401n), o("b", 2401n), o("a", 2400n, 20790), o("b", 2399n, 20790)]);
    expect([...(m.rates.get(20) ?? [])]).toEqual([[20791, 2401n]]);
    expect(m.conflicts).toEqual([{ nodeId: 20, period: 20790, rates: [2399n, 2400n] }]);
  });
});
