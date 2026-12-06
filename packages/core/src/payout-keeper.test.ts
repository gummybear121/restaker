import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { loadSnapshotFixture } from "../test/fixtures.ts";
import { parseMirrorJson } from "./mirror/json.ts";
import type { Account } from "./mirror/schemas.ts";
import { AccountSchema } from "./mirror/schemas.ts";
import type { KeeperClient } from "./payout-keeper.ts";
import { payoutReasons, planPayoutTriggers, stakePeriodStartOf } from "./payout-keeper.ts";
import { buildSnapshot } from "./snapshot.ts";

const DIR = join(import.meta.dirname, "..", "test", "fixtures", "mainnet", "pd-20792");
const account = (id: string): Account =>
  AccountSchema.parse(parseMirrorJson(readFileSync(join(DIR, `account-${id}.json`), "utf8")));
const fx = loadSnapshotFixture(20792);
const live = new Set(buildSnapshot(fx.stake, fx.nodePages).nodes.map((n) => n.nodeId));

const removedNodeHolder = account("0.0.10223690"); // node 27 (removed), stake_period_start 2026-03-18
const dailyPaid = account("0.0.10928850"); // node 20, paid daily at about 11:00 UTC

const client = (a: Account, over: Partial<KeeperClient> = {}): KeeperClient => ({
  accountId: a.account,
  tier: "free",
  account: a,
  ...over,
});

describe("fixture facts", () => {
  it("stake_period_start periods and live nodes at period 20792", () => {
    expect(stakePeriodStartOf(removedNodeHolder)).toBe(20530); // 262 days before 20792
    expect(stakePeriodStartOf(dailyPaid)).toBe(20791); // paid on 20792 through 20791
    expect(live.has(27)).toBe(false);
    expect(live.has(20)).toBe(true);
  });
});

describe("stale_365 protection", () => {
  it("0.0.10223690 at 262 days: not yet stale", () => {
    expect(payoutReasons(client(removedNodeHolder), 20792)).toEqual([]);
    expect(
      planPayoutTriggers({ period: 20792, clients: [client(removedNodeHolder)], liveNodeIds: live }),
    ).toEqual({
      triggers: [],
      skipped: [],
    });
  });

  it("applies strictly after 300 days (STALE_DAYS), as the checker's stale segment does", () => {
    expect(payoutReasons(client(removedNodeHolder), 20530 + 300)).toEqual([]);
    expect(payoutReasons(client(removedNodeHolder), 20530 + 301)).toEqual(["stale_365"]);
  });

  it("0.0.10223690 past 300 days on removed node 27: skipped, a trigger would pay 0", () => {
    expect(
      planPayoutTriggers({ period: 20530 + 301, clients: [client(removedNodeHolder)], liveNodeIds: live }),
    ).toEqual({
      triggers: [],
      skipped: [{ accountId: "0.0.10223690", reasons: ["stale_365"], skip: "removed-node" }],
    });
  });

  it("0.0.10928850 on live node 20, if left unpaid past 300 days: trigger with the periods it pays", () => {
    const period = 20791 + 301;
    const r = planPayoutTriggers({ period, clients: [client(dailyPaid)], liveNodeIds: live });
    expect(r.skipped).toEqual([]);
    expect(r.triggers).toEqual([
      {
        accountId: "0.0.10928850",
        reason: "stale_365",
        reasons: ["stale_365"],
        period,
        stakePeriodStart: 20791,
        pays: { first: 20792, last: period - 1 },
        forfeitStartsPeriod: 20791 + 367,
        pendingReward: 0n,
      },
    ]);
  });

  it("forfeitStartsPeriod is the first period in which the 365-day clamp drops a period", () => {
    const at = (period: number) =>
      planPayoutTriggers({ period, clients: [client(dailyPaid)], liveNodeIds: live }).triggers[0]?.pays;
    expect(at(20791 + 366)).toEqual({ first: 20792, last: 20791 + 365 });
    expect(at(20791 + 367)).toEqual({ first: 20793, last: 20791 + 366 });
  });
});

describe("pre_assessment for paid clients", () => {
  const paid = (pdTo: number) => client(dailyPaid, { tier: "paid", assessmentPdTo: pdTo });

  it("0.0.10928850 already paid through 20791: no trigger for an assessment ending 20791", () => {
    expect(payoutReasons(paid(20791), 20792)).toEqual([]);
  });

  it("no trigger while the assessed month is not over (it cannot pay the last period yet)", () => {
    expect(payoutReasons(paid(20792), 20792)).toEqual([]);
  });

  it("assessment ending 20792, keeper on 20793 before the daily payout: trigger pays 20792", () => {
    const r = planPayoutTriggers({ period: 20793, clients: [paid(20792)], liveNodeIds: live });
    expect(r.triggers).toEqual([
      {
        accountId: "0.0.10928850",
        reason: "pre_assessment",
        reasons: ["pre_assessment"],
        period: 20793,
        stakePeriodStart: 20791,
        pays: { first: 20792, last: 20792 },
        forfeitStartsPeriod: 20791 + 367,
        pendingReward: 0n,
      },
    ]);
  });

  it("free clients never get pre-assessment triggers", () => {
    expect(payoutReasons(client(dailyPaid, { assessmentPdTo: 20792 }), 20793)).toEqual([]);
  });

  it("one trigger serves both reasons; pre_assessment is the recorded one", () => {
    const r = planPayoutTriggers({ period: 20791 + 301, clients: [paid(20791 + 300)], liveNodeIds: live });
    expect(r.triggers.map((t) => [t.reason, t.reasons])).toEqual([
      ["pre_assessment", ["pre_assessment", "stale_365"]],
    ]);
  });

  it("an account already triggered this period is skipped", () => {
    const r = planPayoutTriggers({
      period: 20793,
      clients: [paid(20792)],
      liveNodeIds: live,
      triggeredThisPeriod: new Set(["0.0.10928850"]),
    });
    expect(r).toEqual({
      triggers: [],
      skipped: [{ accountId: "0.0.10928850", reasons: ["pre_assessment"], skip: "already-triggered" }],
    });
  });
});

describe("planPayoutTriggers", () => {
  it("keeps input order and is deterministic", () => {
    const input = {
      period: 20531 + 301,
      clients: [
        client(removedNodeHolder),
        client(dailyPaid, { tier: "paid" as const, assessmentPdTo: 20831 }),
      ],
      liveNodeIds: live,
    };
    const r = planPayoutTriggers(input);
    expect(r.skipped.map((s) => s.accountId)).toEqual(["0.0.10223690"]);
    expect(r.triggers.map((t) => t.accountId)).toEqual(["0.0.10928850"]);
    expect(planPayoutTriggers(input)).toEqual(r);
  });
});
