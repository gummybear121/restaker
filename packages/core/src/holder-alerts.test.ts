import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { loadSnapshotFixture } from "../test/fixtures.ts";
import type { HolderAlertState, HolderView } from "./holder-alerts.ts";
import { holderAlerts, nodeCondition, staleLevel } from "./holder-alerts.ts";
import { parseMirrorJson } from "./mirror/json.ts";
import type { Account } from "./mirror/schemas.ts";
import { AccountSchema } from "./mirror/schemas.ts";
import { diffNodeEntries, rawNodeEntries } from "./node-events.ts";
import type { NodeState, Snapshot } from "./snapshot.ts";
import { buildSnapshot, findNode } from "./snapshot.ts";
import { hbarToTinybar } from "./units.ts";

const DIR = join(import.meta.dirname, "..", "test", "fixtures", "mainnet", "pd-20792");
const fx = loadSnapshotFixture(20792);
const snap = buildSnapshot(fx.stake, fx.nodePages); // real mainnet, period 20792, R = 4967
const account = (id: string): Account =>
  AccountSchema.parse(parseMirrorJson(readFileSync(join(DIR, `account-${id}.json`), "utf8")));

// Real accounts.
const removedHolder = account("0.0.10223690"); // 1,074,882 HBAR on removed node_id 27
const whale = account("0.0.10928850"); // 793,822,569 HBAR on node_id 20 (0.0.23, over cap, rate 2401)
const treasury = account("0.0.800"); // not node-staked

const node = (s: Snapshot, id: number): NodeState => {
  const n = findNode(s, id);
  if (!n) throw new Error(`node_id ${id} not in snapshot ${s.period}`);
  return n;
};

/** Derived: the real snapshot with node_id `id` edited. */
const withNode = (s: Snapshot, id: number, edit: Partial<NodeState>): Snapshot => ({
  ...s,
  nodes: s.nodes.map((n) => (n.nodeId === id ? { ...n, ...edit } : n)),
});
/** Derived: the real snapshot without node_id `id`. */
const withoutNode = (s: Snapshot, id: number): Snapshot => ({
  ...s,
  nodes: s.nodes.filter((n) => n.nodeId !== id),
});
/** Derived: the real snapshot relabelled as another period (same nodes and R). */
const atPeriod = (s: Snapshot, period: number): Snapshot => ({ ...s, period });

const view = (snapshot: Snapshot, acct: Account): HolderView => ({ snapshot, account: acct });

// Derived: the real 0.0.10223690 restaked to live node_id 7 (0.0.10, 373.9M rewarded, 31.1M room under β).
const onNode7: Account = { ...removedHolder, staked_node_id: 7 };
const R = 4967n;

describe("holderAlerts on the real pd-20792 snapshot", () => {
  it("baseline: the real snapshot against itself (relabelled a day earlier) raises nothing", () => {
    // Derived previous: the real snapshot as period 20791.
    for (const a of [removedHolder, whale, treasury, onNode7]) {
      const r = holderAlerts(view(atPeriod(snap, 20791), a), view(snap, a));
      expect(r.alerts).toEqual([]);
    }
  });

  it("node-removed: the whale's node_id 20 (0.0.23) leaves the snapshot", () => {
    // Derived current: the real snapshot minus node_id 20, as period 20793.
    const cur = withoutNode(atPeriod(snap, 20793), 20);
    // Derived current account: the real whale with a non-zero pending reward on the node.
    const prevAcct: Account = { ...whale, pending_reward: 19_000_000_000_000n };
    const r = holderAlerts(view(snap, prevAcct), view(cur, whale));
    expect(r.alerts.map((a) => a.kind)).toEqual(["node-removed"]);
    const [a] = r.alerts;
    expect(a?.id).toBe("node-removed:0.0.10928850:20793");
    expect(a?.severity).toBe("critical");
    expect(a?.title).toBe("Your node 0.0.23 (node_id 20) was removed");
    expect(a?.facts).toEqual({
      nodeId: 20,
      nodeAccountId: "0.0.23",
      lastSeenPeriod: 20792,
      stakeHbar: 793_822_569n,
      networkRate: R,
      dailyLoss: 793_822_569n * R,
      pendingRewardForfeited: 19_000_000_000_000n,
    });
    expect(r.state).toMatchObject({ nodeId: 20, node: "removed", period: 20793 });
  });

  it("node-removed: real 0.0.10223690 on node_id 27, with a derived previous snapshot that still lists 27", () => {
    // Derived previous: the real snapshot as period 20791 plus a node_id 27 (account and stake copied
    // from node_id 26 for shape only). The real current snapshot has no node_id 27.
    const n26 = node(snap, 26);
    const prev: Snapshot = {
      ...atPeriod(snap, 20791),
      nodes: [...snap.nodes, { ...n26, nodeId: 27, accountId: "0.0.30" }].sort((a, b) => a.nodeId - b.nodeId),
    };
    const r = holderAlerts(view(prev, removedHolder), view(snap, removedHolder));
    expect(r.alerts.map((a) => a.id)).toEqual(["node-removed:0.0.10223690:20792"]);
    expect(r.alerts[0]?.facts).toMatchObject({
      nodeId: 27,
      stakeHbar: 1_074_882n,
      dailyLoss: 1_074_882n * R,
      pendingRewardForfeited: 37_031_702_284n, // the real mirror pending_reward, forfeited
    });
  });

  it("an already-removed node (real: node_id 27 absent from both) is not news", () => {
    const r = holderAlerts(view(atPeriod(snap, 20791), removedHolder), view(snap, removedHolder));
    expect(r.alerts).toEqual([]);
    expect(r.state.node).toBe("removed");
  });

  it("node-over-cap: the whale's node_id 20 crosses max_stake (previous derived under cap)", () => {
    // Derived previous: node_id 20's rewarded stake lowered to 400M HBAR (under 405M = 90% of 450M).
    const prev = withNode(atPeriod(snap, 20791), 20, { stakeRewarded: hbarToTinybar(400_000_000n) });
    const r = holderAlerts(view(prev, whale), view(snap, whale));
    expect(r.alerts.map((a) => a.kind)).toEqual(["node-over-cap"]);
    const [a] = r.alerts;
    expect(a?.severity).toBe("warning");
    expect(a?.facts).toMatchObject({
      nodeId: 20,
      nodeAccountId: "0.0.23",
      rate: 2401n, // real published-R projection for 0.0.23
      previousRate: R,
      networkRate: R,
      stakeHbar: 793_822_569n,
      dailyLoss: 793_822_569n * (R - 2401n), // ≈ 20.4M HBAR a day
    });
  });

  it("node-over-cap: node_id 7 (0.0.10) raised past max_stake (current derived)", () => {
    // Derived current: node_id 7's rewarded stake raised from 373.9M to 460M HBAR.
    const cur = withNode(atPeriod(snap, 20793), 7, { stakeRewarded: hbarToTinybar(460_000_000n) });
    const r = holderAlerts(view(snap, onNode7), view(cur, onNode7));
    const rate = (R * 450_000_000n) / 460_000_000n; // 4859
    expect(rate).toBe(4859n);
    expect(r.alerts.map((a) => a.kind)).toEqual(["node-over-cap"]);
    expect(r.alerts[0]?.facts).toMatchObject({ rate, dailyLoss: 1_074_882n * (R - rate) });
  });

  it("node-near-cap: node_id 7 loses its room under β (current derived)", () => {
    // Derived current: node_id 7's rewarded stake raised to 420M HBAR (over 405M, under 450M).
    const cur = withNode(atPeriod(snap, 20793), 7, { stakeRewarded: hbarToTinybar(420_000_000n) });
    const r = holderAlerts(view(snap, onNode7), view(cur, onNode7));
    expect(r.alerts.map((a) => [a.kind, a.severity])).toEqual([["node-near-cap", "watch"]]);
    expect(r.alerts[0]?.facts).toEqual({
      nodeId: 7,
      nodeAccountId: "0.0.10",
      stakeRewarded: hbarToTinybar(420_000_000n),
      maxStake: hbarToTinybar(450_000_000n),
      fillBps: 9333n,
      headroom: hbarToTinybar(30_000_000n),
      bufferBps: 1000n,
    });
  });

  it("recovered: the whale's node_id 20 drops back under max_stake (current derived)", () => {
    // Derived current: node_id 20's rewarded stake lowered to 300M HBAR.
    const cur = withNode(atPeriod(snap, 20793), 20, { stakeRewarded: hbarToTinybar(300_000_000n) });
    const r = holderAlerts(view(snap, whale), view(cur, whale));
    expect(r.alerts.map((a) => [a.kind, a.severity])).toEqual([["recovered", "info"]]);
    expect(r.alerts[0]?.facts).toMatchObject({ rate: R, nearCap: false });
  });

  it("recovered into near-cap raises recovered only (with nearCap), not a separate near-cap", () => {
    // Derived current: node_id 20's rewarded stake lowered to 440M HBAR (under max, over 405M).
    const cur = withNode(atPeriod(snap, 20793), 20, { stakeRewarded: hbarToTinybar(440_000_000n) });
    const r = holderAlerts(view(snap, whale), view(cur, whale));
    expect(r.alerts.map((a) => a.kind)).toEqual(["recovered"]);
    expect(r.alerts[0]?.facts).toMatchObject({ nearCap: true });
  });

  it("node-changed: a NODEUPDATE on the holder's node, from the real raw entries", () => {
    // Derived current raw entries: the real node_id 20 entry with a new description.
    const before = rawNodeEntries(fx.nodePages);
    const after = new Map(before);
    const e20 = before.get(20);
    after.set(20, { ...e20, description: "derived: renamed" });
    const events = diffNodeEntries(before, after, 20793);
    expect(events).toEqual([{ nodeId: 20, period: 20793, kind: "updated", fields: ["description"] }]);

    const cur = atPeriod(snap, 20793);
    const r = holderAlerts(view(snap, whale), view(cur, whale), { nodeEvents: events });
    expect(r.alerts.map((a) => [a.id, a.severity])).toEqual([["node-changed:0.0.10928850:20793", "watch"]]);
    expect(r.alerts[0]?.facts).toEqual({ nodeId: 20, events });
    // Another node's event or an event outside the window does not concern this holder.
    const other = { nodeId: 7, period: 20793, kind: "updated" as const, fields: ["memo"] };
    const old = { nodeId: 20, period: 20792, kind: "updated" as const, fields: ["memo"] };
    expect(holderAlerts(view(snap, whale), view(cur, whale), { nodeEvents: [other, old] }).alerts).toEqual(
      [],
    );
  });

  it("a deleted event already covered by node-removed is not repeated as node-changed", () => {
    // Derived current: node_id 20 removed; its raw entry is gone, so the diff reports "deleted".
    const before = rawNodeEntries(fx.nodePages);
    const after = new Map(before);
    after.delete(20);
    const events = diffNodeEntries(before, after, 20793);
    expect(events.map((e) => e.kind)).toEqual(["deleted"]);
    const cur = withoutNode(atPeriod(snap, 20793), 20);
    const r = holderAlerts(view(snap, whale), view(cur, whale), { nodeEvents: events });
    expect(r.alerts.map((a) => a.kind)).toEqual(["node-removed"]);
  });

  it("several conditions at once come most severe first", () => {
    // Derived: node_id 20 under cap before, over cap now, plus a NODEUPDATE in the window.
    const prev = withNode(atPeriod(snap, 20791), 20, { stakeRewarded: hbarToTinybar(100_000_000n) });
    const events = [{ nodeId: 20, period: 20792, kind: "updated" as const, fields: ["memo"] }];
    const r = holderAlerts(view(prev, whale), view(snap, whale), { nodeEvents: events });
    expect(r.alerts.map((a) => a.kind)).toEqual(["node-over-cap", "node-changed"]);
  });
});

describe("stale: the 365-day protection", () => {
  // Real 0.0.10223690 stake_period_start is period 20530 (262 unpaid days at 20792); derived: restaked
  // to live node_id 7 with the same start, and the real snapshot relabelled to later periods.
  const at = (p: number) => view(atPeriod(snap, p), onNode7);

  it("crossing 300, then 330 and 350, each alerts once; the period in between does not", () => {
    expect(staleLevel(300)).toBe(0);
    expect(staleLevel(301)).toBe(300);
    expect(staleLevel(351)).toBe(350);

    const r300 = holderAlerts(at(20830), at(20831)); // unpaid 300 → 301
    expect(r300.alerts.map((a) => [a.id, a.severity])).toEqual([["stale:0.0.10223690:20831", "warning"]]);
    expect(r300.alerts[0]?.facts).toEqual({
      nodeId: 7,
      threshold: 300,
      unpaidDays: 301,
      stakePeriodStart: 20530,
      forfeitStartsPeriod: 20530 + 367,
      daysUntilForfeit: 20897 - 20831,
      pendingReward: 37_031_702_284n,
    });

    const r301 = holderAlerts(at(20831), at(20832), { state: r300.state });
    expect(r301.alerts).toEqual([]);

    // With the stored state, a gap of many periods still alerts each new threshold only once.
    const r330 = holderAlerts(at(20832), at(20861), { state: r301.state }); // unpaid 331
    expect(r330.alerts.map((a) => a.facts)).toMatchObject([{ threshold: 330 }]);
    const r350 = holderAlerts(at(20861), at(20881), { state: r330.state }); // unpaid 351
    expect(r350.alerts.map((a) => [a.kind, a.severity])).toEqual([["stale", "critical"]]);
    expect(holderAlerts(at(20881), at(20882), { state: r350.state }).alerts).toEqual([]);
  });

  it("a payout (new stake_period_start) resets the ladder", () => {
    const r = holderAlerts(at(20830), at(20831));
    // Derived: the payout lands, stake_period_start moves to period 20831 (1799798400 s).
    const paid: Account = { ...onNode7, stake_period_start: "1799798400.000000000" };
    const after = holderAlerts(view(atPeriod(snap, 20831), onNode7), view(atPeriod(snap, 20832), paid), {
      state: r.state,
    });
    expect(after.alerts).toEqual([]);
    expect(after.state.stale).toEqual({ stakePeriodStart: 20831, level: 0 });
  });

  it("no stale alert on a removed node (its pending reward is already lost)", () => {
    const r = holderAlerts(
      view(atPeriod(snap, 20830), removedHolder),
      view(atPeriod(snap, 20831), removedHolder),
    );
    expect(r.alerts).toEqual([]);
  });
});

describe("repeat suppression via the stored state", () => {
  it("a persisting condition never alerts again; it does after clearing and returning", () => {
    const under = (p: number) =>
      withNode(atPeriod(snap, p), 20, { stakeRewarded: hbarToTinybar(400_000_000n) }); // derived
    const over = (p: number) => atPeriod(snap, p); // real: 0.0.23 over cap

    const d1 = holderAlerts(view(under(20791), whale), view(over(20792), whale));
    expect(d1.alerts.map((a) => a.kind)).toEqual(["node-over-cap"]);
    // Next period still over cap. Even a stale "previous" that shows it under cap is overridden by the state.
    const d2 = holderAlerts(view(under(20792), whale), view(over(20793), whale), { state: d1.state });
    expect(d2.alerts).toEqual([]);
    const d3 = holderAlerts(view(over(20793), whale), view(under(20794), whale), { state: d2.state });
    expect(d3.alerts.map((a) => a.kind)).toEqual(["recovered"]);
    const d4 = holderAlerts(view(under(20794), whale), view(over(20795), whale), { state: d3.state });
    expect(d4.alerts.map((a) => a.id)).toEqual(["node-over-cap:0.0.10928850:20795"]);
  });

  it("never alerts twice for the same kind in the same period, even on a re-run with an older previous", () => {
    const prev = withNode(atPeriod(snap, 20791), 20, { stakeRewarded: hbarToTinybar(400_000_000n) }); // derived
    const first = holderAlerts(view(prev, whale), view(snap, whale));
    expect(first.alerts).toHaveLength(1);
    expect(first.state.lastAlerted).toEqual({ "node-over-cap": 20792 });
    // Re-run of the same period with a state that (by mistake) says "ok": still suppressed.
    const forced: HolderAlertState = { ...first.state, node: "ok" };
    expect(holderAlerts(view(prev, whale), view(snap, whale), { state: forced }).alerts).toEqual([]);
  });

  it("the state is JSON-safe and round-trips", () => {
    const prev = withNode(atPeriod(snap, 20791), 20, { stakeRewarded: hbarToTinybar(400_000_000n) }); // derived
    const { state } = holderAlerts(view(prev, whale), view(snap, whale));
    const back = JSON.parse(JSON.stringify(state)) as HolderAlertState;
    expect(back).toEqual(state);
    expect(back).toEqual({
      accountId: "0.0.10928850",
      period: 20792,
      nodeId: 20,
      node: "over-cap",
      stale: { stakePeriodStart: 20791, level: 0 },
      lastAlerted: { "node-over-cap": 20792 },
    });
  });

  it("moving to another node uses the previous snapshot as the baseline for the new node", () => {
    // Derived: the whale was alerted on node_id 20, then moved to node_id 7 (state still on 20).
    const prev = withNode(atPeriod(snap, 20791), 20, { stakeRewarded: hbarToTinybar(400_000_000n) });
    const { state } = holderAlerts(view(prev, whale), view(snap, whale));
    const moved: Account = { ...whale, staked_node_id: 7, stake_period_start: "1796515200.000000000" };
    const r = holderAlerts(view(snap, whale), view(atPeriod(snap, 20793), moved), { state });
    expect(r.alerts).toEqual([]);
    expect(r.state).toMatchObject({ nodeId: 7, node: "ok" });
  });
});

describe("holders with nothing to track, and bad input", () => {
  it("not node-staked (real 0.0.800) or decline_reward: no alerts, nothing tracked", () => {
    const r = holderAlerts(view(atPeriod(snap, 20791), treasury), view(snap, treasury));
    expect(r.alerts).toEqual([]);
    expect(r.state).toMatchObject({ nodeId: null, node: null, stale: null });
    // Derived: the whale with decline_reward set, on a node that leaves the snapshot.
    const declined: Account = { ...whale, decline_reward: true };
    const cur = withoutNode(atPeriod(snap, 20793), 20);
    expect(holderAlerts(view(snap, declined), view(cur, declined)).alerts).toEqual([]);
  });

  it("nodeCondition classifies the real nodes", () => {
    expect(nodeCondition(snap, 20)).toBe("over-cap"); // 0.0.23, 930.7M
    expect(nodeCondition(snap, 4)).toBe("near-cap"); // 0.0.7, 446.2M
    expect(nodeCondition(snap, 7)).toBe("ok"); // 0.0.10, 373.9M
    expect(nodeCondition(snap, 27)).toBe("removed");
  });

  it("throws on a different account, periods out of order, or a state from the future", () => {
    expect(() => holderAlerts(view(snap, whale), view(atPeriod(snap, 20793), removedHolder))).toThrow(
      RangeError,
    );
    expect(() => holderAlerts(view(snap, whale), view(snap, whale))).toThrow(RangeError);
    const state: HolderAlertState = {
      accountId: "0.0.10928850",
      period: 20800,
      nodeId: 20,
      node: "over-cap",
      stale: null,
      lastAlerted: {},
    };
    expect(() => holderAlerts(view(atPeriod(snap, 20791), whale), view(snap, whale), { state })).toThrow(
      RangeError,
    );
    expect(() =>
      holderAlerts(view(atPeriod(snap, 20791), whale), view(snap, whale), {
        state: { ...state, accountId: "0.0.1", period: 20791 },
      }),
    ).toThrow(RangeError);
  });
});
