import { DEFAULT_STAKING_CONFIG, type Snapshot, type StakingConfig } from "@restaker/core";
import { describe, expect, it } from "vitest";
import {
  buildShortSnapshot,
  checkNetworkRate,
  checkNodeRates,
  checkPayout,
  longestConsecutiveRun,
  rateTable,
  shortPeriodOf,
  v14Verdict,
} from "./compare.ts";

const HBAR = 100_000_000n;
const config: StakingConfig = {
  ...DEFAULT_STAKING_CONFIG,
  periodMins: 1,
  startThreshold: 0n,
  maxStake: 1_000n * HBAR,
  rewardBalanceThreshold: 1_000_000n * HBAR,
};
/** A minute-aligned start: period P0 opens at P0 × 60 s. */
const P0 = 29_000_000;

interface FixtureNode {
  id: number;
  stakeRewarded: bigint;
  maxStake?: bigint;
  /** reward_rate_start: the rate paid for the previous period. */
  rate: bigint;
}

function snapshotTexts(
  period: number,
  R: bigint,
  T: bigint,
  nodes: FixtureNode[],
  unreserved = 10_000_000n * HBAR,
) {
  const from = `${period * 60}.000000001`;
  const to = `${period * 60 + 60}.000000000`;
  const stake = `{"max_stake_rewarded":${650_000_000n * HBAR},"max_staking_reward_rate_per_hbar":${R},"max_total_reward":${R * T},"node_reward_fee_fraction":0.1,"reserved_staking_rewards":0,"reward_balance_threshold":${config.rewardBalanceThreshold},"stake_total":${T * HBAR},"staking_period":{"from":"${from}","to":"${to}"},"staking_period_duration":1,"staking_periods_stored":365,"staking_reward_fee_fraction":0.1,"staking_reward_rate":${R},"staking_start_threshold":0,"unreserved_staking_reward_balance":${unreserved}}`;
  const nodeJson = nodes.map(
    (n) =>
      `{"node_id":${n.id},"node_account_id":"0.0.${n.id + 3}","description":null,"max_stake":${n.maxStake ?? config.maxStake},"min_stake":0,"stake":${n.stakeRewarded},"stake_not_rewarded":0,"stake_rewarded":${n.stakeRewarded},"reward_rate_start":${n.rate},"staking_period":{"from":"${from}","to":"${to}"}}`,
  );
  return { stake, nodes: `{"nodes":[${nodeJson.join(",")}],"links":{"next":null}}` };
}

function snap(period: number, R: bigint, T: bigint, nodes: FixtureNode[], unreserved?: bigint): Snapshot {
  const t = snapshotTexts(period, R, T, nodes, unreserved);
  return buildShortSnapshot(t.stake, [t.nodes], 1);
}

/** floor(6849 × 1000 / 1500): node 0 with 1,500 HBAR rewarded against a 1,000 HBAR cap. */
const CAPPED = 4566n;
const R = 6849n;

/** Periods P0 … P0+n−1: node 0 over its cap, node 1 under it, T = 2,000 HBAR. */
function series(n: number): Snapshot[] {
  return Array.from({ length: n }, (_, i) =>
    snap(P0 + i, R, 2_000n, [
      { id: 0, stakeRewarded: 1_500n * HBAR, rate: i === 0 ? 0n : CAPPED },
      { id: 1, stakeRewarded: 500n * HBAR, rate: i === 0 ? 0n : R },
    ]),
  );
}

describe("shortPeriodOf", () => {
  it("numbers minutes for periodMins = 1 and epoch days for 1440", () => {
    expect(shortPeriodOf(P0 * 60 + 59, 1)).toBe(P0);
    expect(shortPeriodOf(P0 * 60 + 60, 1)).toBe(P0 + 1);
    expect(shortPeriodOf(1_796_428_800, 1440)).toBe(20_792); // 2026-12-05
    expect(() => shortPeriodOf(0, 0)).toThrow();
  });

  it("buildShortSnapshot numbers the snapshot by its staking_period.from", () => {
    expect(series(1)[0]?.period).toBe(P0);
  });
});

describe("checkNodeRates", () => {
  const [a, b] = series(2) as [Snapshot, Snapshot];

  it("predicts the capped and uncapped rates from the earlier snapshot", () => {
    const checks = checkNodeRates(a, b, [0, 1], config);
    expect(checks.map((c) => [c.nodeId, c.capped, c.predicted, c.observed, c.ok])).toEqual([
      [0, true, CAPPED, CAPPED, true],
      [1, false, R, R, true],
    ]);
    expect(checks[0]?.period).toBe(P0);
  });

  it("flags a published rate that differs by one tinybar", () => {
    const off = snap(P0 + 1, R, 2_000n, [
      { id: 0, stakeRewarded: 1_500n * HBAR, rate: CAPPED + 1n },
      { id: 1, stakeRewarded: 500n * HBAR, rate: R },
    ]);
    expect(checkNodeRates(a, off, [0, 1], config).map((c) => c.ok)).toEqual([false, true]);
  });

  it("refuses non-consecutive snapshots and missing nodes", () => {
    expect(() => checkNodeRates(a, a, [0], config)).toThrow(/not consecutive/);
    expect(() => checkNodeRates(a, b, [7], config)).toThrow(/node 7 missing/);
  });
});

describe("checkNetworkRate", () => {
  it("is exact when 0.0.800 is above its threshold", () => {
    const c = checkNetworkRate(series(2)[1] as Snapshot, config);
    expect(c).toMatchObject({ published: R, computedMin: R, computedMax: R, exact: true, ok: true });
  });

  it("fails a wrong R and refuses an inexact (b < 1) check", () => {
    const wrong = snap(P0 + 1, R - 1n, 2_000n, []);
    expect(checkNetworkRate(wrong, config).ok).toBe(false);
    const low = snap(P0 + 1, R, 2_000n, [], 10n * HBAR);
    expect(checkNetworkRate(low, config).ok).toBe(false);
  });
});

describe("checkPayout", () => {
  const rates = rateTable(series(12));

  it("keys rates by the period they were paid for", () => {
    expect(rates.get(`0:${P0}`)).toBe(CAPPED);
    expect(rates.get(`1:${P0 + 10}`)).toBe(R);
    expect(rates.get(`1:${P0 + 11}`)).toBeUndefined();
  });

  it("matches a payout over start+1 … trigger−1, whole HBAR × rate", () => {
    // 800.5 HBAR staked to node 0 since P0; paid in P0+6 for P0+1 … P0+5.
    const c = checkPayout(
      {
        accountId: "0.0.1001",
        nodeId: 0,
        transactionId: "tx",
        triggerPeriod: P0 + 6,
        stakePeriodStart: P0,
        totalStake: 800n * HBAR + HBAR / 2n,
        observed: 5n * 800n * CAPPED,
      },
      rates,
      config,
    );
    expect(c).toMatchObject({ first: P0 + 1, last: P0 + 5, predicted: 5n * 800n * CAPPED, ok: true });
  });

  it("uses the stake at the start of the first period when the balance changed in it", () => {
    const c = checkPayout(
      {
        accountId: "0.0.1001",
        nodeId: 1,
        transactionId: "tx",
        triggerPeriod: P0 + 4,
        stakePeriodStart: P0,
        totalStake: 600n * HBAR,
        stakeAtStartOfLastRewardedPeriod: 500n * HBAR,
        observed: 500n * R + 2n * 600n * R,
      },
      rates,
      config,
    );
    expect(c.ok).toBe(true);
  });

  it("after a switch, pays nothing for the switch period and records the forfeit", () => {
    // Switched from node 0 to node 1 in P0+3; next payout in P0+7 pays P0+4 … P0+6 on node 1.
    const c = checkPayout(
      {
        accountId: "0.0.1002",
        nodeId: 1,
        transactionId: "tx",
        triggerPeriod: P0 + 7,
        stakePeriodStart: P0 + 3,
        switchPeriod: P0 + 3,
        totalStake: 700n * HBAR,
        observed: 3n * 700n * R,
      },
      rates,
      config,
      0,
    );
    expect(c).toMatchObject({ first: P0 + 4, last: P0 + 6, ok: true, forfeited: 700n * CAPPED });
    // Had the network also paid the switch period, the check fails.
    const paidSwitch = checkPayout({ ...c, observed: 4n * 700n * R }, rates, config, 0);
    expect(paidSwitch.ok).toBe(false);
  });

  it("cannot pass a payout whose span has no published rate", () => {
    const c = checkPayout(
      {
        accountId: "0.0.1001",
        nodeId: 1,
        transactionId: "tx",
        triggerPeriod: P0 + 13,
        stakePeriodStart: P0 + 9,
        totalStake: 500n * HBAR,
        observed: 3n * 500n * R,
      },
      rates,
      config,
    );
    expect(c.missingRates).toEqual([P0 + 11, P0 + 12]);
    expect(c.ok).toBe(false);
  });
});

describe("v14Verdict", () => {
  const snaps = series(32);
  const nodeChecks = snaps
    .slice(1)
    .flatMap((s, i) => checkNodeRates(snaps[i] as Snapshot, s, [0, 1], config));
  const networkChecks = snaps.slice(1).map((s) => checkNetworkRate(s, config));
  const rates = rateTable(snaps);
  const payout = checkPayout(
    {
      accountId: "0.0.1002",
      nodeId: 1,
      transactionId: "tx",
      triggerPeriod: P0 + 20,
      stakePeriodStart: P0 + 15,
      switchPeriod: P0 + 15,
      totalStake: 700n * HBAR,
      observed: 4n * 700n * R,
    },
    rates,
    config,
    0,
  );

  it("passes with 31 consecutive periods, both rate kinds, a payout and a forfeit", () => {
    const v = v14Verdict(nodeChecks, networkChecks, [payout]);
    expect(v).toMatchObject({
      pass: true,
      consecutivePeriods: 31,
      cappedChecks: 31,
      uncappedChecks: 31,
      forfeitChecks: 1,
    });
  });

  it("fails on too few periods, a missing kind or any mismatch", () => {
    expect(v14Verdict(nodeChecks.slice(0, 20), networkChecks, [payout]).failures).toEqual([
      "only 10 consecutive periods checked, need 30",
    ]);
    const onlyCapped = nodeChecks.filter((c) => c.capped);
    expect(v14Verdict(onlyCapped, networkChecks, [payout]).failures).toEqual(["no uncapped rate observed"]);
    expect(v14Verdict(nodeChecks, networkChecks, []).failures).toEqual([
      "no payout observed",
      "no switch-period forfeit observed",
    ]);
    const bad = v14Verdict(nodeChecks, networkChecks, [{ ...payout, ok: false }]);
    expect(bad.pass).toBe(false);
    expect(bad.failures[0]).toMatch(/^payout tx to 0.0.1002/);
  });

  it("does not count a payout made in the switch period itself as showing the forfeit", () => {
    const same = checkPayout(
      {
        accountId: "0.0.1002",
        nodeId: 1,
        transactionId: "tx",
        triggerPeriod: P0 + 15,
        stakePeriodStart: P0 + 15,
        switchPeriod: P0 + 15,
        totalStake: 700n * HBAR,
        observed: 0n,
      },
      rates,
      config,
      0,
    );
    expect(same.ok).toBe(true);
    expect(v14Verdict(nodeChecks, networkChecks, [same]).failures).toEqual([
      "no switch-period forfeit observed",
    ]);
  });

  it("longestConsecutiveRun ignores order and duplicates", () => {
    expect(longestConsecutiveRun([5, 3, 4, 4, 9, 10])).toBe(3);
    expect(longestConsecutiveRun([])).toBe(0);
  });
});
