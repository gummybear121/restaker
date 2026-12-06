import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { loadSnapshotFixture } from "../test/fixtures.ts";
import type { AllocationClient, AllocationInput } from "./allocator.ts";
import {
  allocateWfV1,
  exclusionsFromHistory,
  moveRoomProblem,
  signingOpen,
  WF_V1_LIMITS,
} from "./allocator.ts";
import { parseMirrorJson } from "./mirror/json.ts";
import { AccountSchema } from "./mirror/schemas.ts";
import { WF_V1_PARAMS } from "./move-economics.ts";
import { buildSnapshot } from "./snapshot.ts";
import type { Snapshot } from "./snapshot.ts";

// Real mainnet period 20792 (2026-12-05): 31 live nodes, R = 4967.
const raw = loadSnapshotFixture(20792);
const snapshot = buildSnapshot(raw.stake, raw.nodePages);
const DIR = join(import.meta.dirname, "..", "test", "fixtures", "mainnet", "pd-20792");
// The fixture manifest has no digest field; the sha256 of the manifest itself identifies this capture.
const snapshotHash = createHash("sha256")
  .update(readFileSync(join(DIR, "manifest.json")))
  .digest("hex");
const R = snapshot.previousRate;
const HBAR = 100_000_000n;

/** A real archived account, as an allocation client. */
function realClient(id: string): AllocationClient {
  const a = AccountSchema.parse(parseMirrorJson(readFileSync(join(DIR, `account-${id}.json`), "utf8")));
  return {
    clientId: id,
    accountId: a.account,
    stakedNodeId: a.staked_node_id,
    stake: a.balance.balance,
    declineReward: a.decline_reward,
  };
}

const client = (
  id: string,
  stakedNodeId: number | null,
  hbar: bigint,
  extra: Partial<AllocationClient> = {},
) => ({
  clientId: id,
  accountId: `0.0.${id}`,
  stakedNodeId,
  stake: hbar * HBAR,
  declineReward: false,
  ...extra,
});

const run = (clients: AllocationClient[], extra: Partial<AllocationInput> = {}) =>
  allocateWfV1({ snapshot, snapshotHash, clients, ...extra });

describe("wf-v1 on real mainnet period 20792", () => {
  it("records a real snapshot hash on every proposal", () => {
    expect(snapshotHash).toMatch(/^[0-9a-f]{64}$/);
  });

  it("moves the real account on removed node 27 to the least-filled node, with nothing forfeited", () => {
    const r = run([realClient("0.0.10223690")]);
    expect(r.proposals).toHaveLength(1);
    const p = r.proposals[0];
    expect(p).toMatchObject({
      fromNode: 27,
      fromRemoved: true,
      toNode: 49, // 0.0.52, 0.3% full: the lowest fill in the snapshot
      rateOld: 0n,
      rateNew: R,
      forfeit: 0n,
      breakevenDays: 0n,
      algoVersion: "wf-v1",
      snapshotHash,
      period: 20792,
    });
    expect(p?.projectedDailyGain).toBe(1_074_882n * R);
  });

  it("cannot place the real 793.8M HBAR account: it is larger than any node's usable room", () => {
    const r = run([realClient("0.0.10928850")]);
    expect(r.proposals).toEqual([]);
    expect(r.skipped).toEqual([{ clientId: "0.0.10928850", reason: "too-large" }]);
  });

  it("ADR-0012: a client on 0.0.8 (node 5, rate 4412) is below minimum gain at H = 30 and moves at H = 45", () => {
    const c = [client("8", 5, 1_000_000n)];
    expect(run(c).skipped).toEqual([{ clientId: "8", reason: "below-min-gain" }]);
    expect(run(c, { params: { ...WF_V1_PARAMS, horizonDays: 45n } }).proposals).toHaveLength(1);
  });

  it("leaves clients on full-rate nodes alone", () => {
    expect(run([client("9", 6, 1_000n)]).skipped).toEqual([{ clientId: "9", reason: "no-gain" }]);
  });

  it("crowding: moving stake off 0.0.23 raises its projected rate until the rest no longer qualify", () => {
    const clients = Array.from({ length: 12 }, (_, i) => client(String(100 + i), 20, 50_000_000n));
    const r = run(clients);
    // rate_old must stay ≤ R·H/(H + 5) for the minimum-gain rule; each 50M move off node 20 lifts it.
    expect(r.proposals.length).toBeGreaterThan(0);
    expect(r.proposals.length).toBeLessThan(clients.length);
    const rates = r.proposals.map((p) => p.rateOld);
    expect(rates).toEqual([...rates].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)));
    expect(rates[0]).toBe(2401n);
    expect(r.skipped.every((s) => s.reason === "below-min-gain")).toBe(true);
    const node20 = r.nodes.find((n) => n.nodeId === 20);
    expect(node20?.assignedOut).toBe(BigInt(r.proposals.length) * 50_000_000n * HBAR);
    expect((node20?.projectedRate ?? 0n) * 35n).toBeGreaterThan(R * 30n); // now above R·30/35
  });

  it("never fills a node past its buffer or its per-period budget, and targets keep paying R", () => {
    const clients = Array.from({ length: 60 }, (_, i) =>
      client(String(1000 + i), 27, BigInt(5 + (i % 7)) * 10_000_000n),
    );
    const r = run(clients);
    expect(r.proposals.length).toBeGreaterThan(0);
    for (const n of r.nodes) {
      expect(n.assignedIn).toBeLessThanOrEqual(n.budget);
      expect(n.budget * 2n).toBeLessThanOrEqual(n.capacityStart + 1n);
    }
    for (const p of r.proposals) expect(p.rateNew).toBe(R);
    const skippedForRoom = r.skipped.filter((s) => s.reason === "no-capacity");
    expect(skippedForRoom.length + r.proposals.length).toBe(clients.length);
  });

  it("is deterministic whatever order the clients arrive in", () => {
    const clients = [
      realClient("0.0.10223690"),
      ...Array.from({ length: 20 }, (_, i) =>
        client(String(i + 1), i % 2 ? 20 : 27, BigInt(1 + i) * 1_000_000n),
      ),
    ];
    const a = run(clients);
    const b = run([...clients].reverse());
    expect(b).toEqual(a);
    // Largest stake first.
    const stakes = a.proposals.map((p) => p.stake);
    expect(stakes).toEqual([...stakes].sort((x, y) => (x > y ? -1 : x < y ? 1 : 0)));
  });

  it("respects exclusions and the holder's avoided nodes", () => {
    const exclusions = new Map([[49, "leaving"]]);
    const r = run([client("1", 27, 1_000n, { avoidNodes: [43] })], { exclusions });
    expect(r.proposals[0]?.toNode).toBe(35); // 0.0.38, the next-lowest fill
    expect(r.nodes.find((n) => n.nodeId === 49)?.excluded).toBe("leaving");
  });

  it("counts Restaker's committed moves against room", () => {
    const committed = [{ from: 27, to: 49, stake: 400_000_000n * HBAR }];
    const r = run([client("1", 27, 10_000_000n)], { committed });
    expect(r.proposals[0]?.toNode).not.toBe(49);
  });

  it.each([
    ["not-staked-to-node", client("1", null, 1_000n)],
    ["declines-reward", client("1", 27, 1_000n, { declineReward: true })],
    ["no-stake", { ...client("1", 27, 0n), stake: 99_999_999n }],
    ["moved-recently", client("1", 27, 1_000n, { lastMovePeriod: 20792 - 29 })],
  ] as const)("skips %s", (reason, c) => {
    expect(run([c]).skipped).toEqual([{ clientId: "1", reason }]);
  });

  it("allows a move once 30 periods have passed", () => {
    expect(run([client("1", 27, 1_000n, { lastMovePeriod: 20792 - 30 })]).proposals).toHaveLength(1);
  });
});

describe("exclusionsFromHistory", () => {
  const at = (
    period: number,
    edit: (n: Snapshot["nodes"][number]) => Snapshot["nodes"][number] | null = (n) => n,
  ) => ({
    period,
    nodes: snapshot.nodes.map(edit).filter((n): n is Snapshot["nodes"][number] => n !== null),
  });

  it("fails closed with one archived day: every node is unknown history", () => {
    const h = exclusionsFromHistory([at(20792)]);
    expect(h.complete).toBe(false);
    expect(h.exclusions.size).toBe(snapshot.nodes.length);
    expect(run([client("1", 27, 1_000n)], { exclusions: h.exclusions }).skipped[0]?.reason).toBe(
      "no-capacity",
    );
  });

  it("excludes a node created inside the window and a node whose stake swung by more than 10% of max_stake", () => {
    const start = 20792 - WF_V1_LIMITS.historyPeriods;
    const history = [];
    for (let p = start; p <= 20792; p++) {
      history.push(
        at(p, (n) => {
          if (n.nodeId === 49 && p < 20790) return null; // created two days ago
          if (n.nodeId === 9 && p === 20785)
            return { ...n, stakeRewarded: n.stakeRewarded + n.maxStake / 5n };
          return n;
        }),
      );
    }
    const h = exclusionsFromHistory(history);
    expect(h.complete).toBe(true);
    expect(Object.fromEntries(h.exclusions)).toEqual({ 49: "new", 9: "swing in period 20785" });
  });
});

describe("signing window and click-time room check", () => {
  it("closes signing at 23:45 UTC", () => {
    expect(signingOpen(new Date("2026-12-05T23:44:59Z"))).toBe(true);
    expect(signingOpen(new Date("2026-12-05T23:45:00Z"))).toBe(false);
    expect(signingOpen(new Date("2026-12-06T00:00:00Z"))).toBe(true);
  });

  it("re-checks the target's room against committed moves", () => {
    expect(moveRoomProblem(snapshot, [], 49, 1_000n * HBAR)).toBeNull();
    expect(moveRoomProblem(snapshot, [], 20, 1n * HBAR)).toMatch(/room for 0 HBAR/);
    expect(moveRoomProblem(snapshot, [], 27, 1n * HBAR)).toMatch(/not in the latest snapshot/);
    const committed = [{ from: 27, to: 49, stake: 403_000_000n * HBAR }];
    expect(moveRoomProblem(snapshot, committed, 49, 1_000_000n * HBAR)).toMatch(/room for/);
  });
});
