import Fastify from "fastify";
import { describe, expect, it } from "vitest";
import type { PreparedStakeMove, ProposalState, Snapshot, StakeMove } from "@restaker/core";
import {
  buildSnapshot,
  moveRoomProblem,
  PreparedStakeMoveSchema,
  stakeMoveExpiresAt,
  stakeMoveProblems,
} from "@restaker/core";
import { buildStakeMove, Mirror } from "@restaker/hedera";
import { loadSnapshotFixture } from "../../../../packages/core/test/fixtures.ts";
import { replayTestnetNodes } from "../../test/replay-fetch.ts";
import type { ProposalRecord, ProposalRouteOptions } from "./routes.ts";
import { registerProposalRoutes } from "./routes.ts";

// Real mainnet snapshot of period 20792 (2026-12-05), archived from the public mirror.
const raw = loadSnapshotFixture(20792);
const snapshot: Snapshot = buildSnapshot(raw.stake, raw.nodePages);
const HBAR = 100_000_000n;
const MORNING = new Date("2026-12-05T14:10:00.000Z");
const CLOSE = new Date("2026-12-05T23:45:00.000Z");

function proposal(over: Partial<ProposalRecord> = {}): ProposalRecord {
  return {
    id: "pd20792-0_0_1234",
    pd: 20792,
    accountId: "0.0.1234",
    fromNode: 5,
    // Node 35 (0.0.38): 60.4M HBAR rewarded of a 450M cap, so far from the 10% buffer.
    toNode: 35,
    stake: 1_000_000n * HBAR,
    rFrom: 1n,
    rTo: 2n,
    gainDay: 1n,
    forfeit: 1n,
    algo: "wf-v1",
    snapshotSha: "0".repeat(64),
    state: "open",
    expiresAt: CLOSE,
    ...over,
  };
}

function server(records: ProposalRecord[], opts: Partial<ProposalRouteOptions> & { at?: Date } = {}) {
  const app = Fastify();
  const byId = new Map(records.map((r) => [r.id, r]));
  const asked: number[] = [];
  registerProposalRoutes(app, {
    network: opts.network ?? "mainnet",
    ...(opts.mirror ? { mirror: opts.mirror } : {}),
    proposals: opts.proposals ?? { get: async (id) => byId.get(id) },
    committedMoves:
      opts.committedMoves ??
      (async (pd) => {
        asked.push(pd);
        return [];
      }),
    latestSnapshot: opts.latestSnapshot ?? (async () => snapshot),
    now: opts.now ?? (() => opts.at ?? MORNING),
  });
  return { app, asked };
}

const post = (app: ReturnType<typeof server>["app"], id: string) =>
  app.inject({ method: "POST", url: `/v1/proposals/${id}/tx` });

describe("POST /v1/proposals/:id/tx builds the proposal's move", () => {
  it("answers fresh bytes: holder pays, target node submits, memo restaker:move:<id>, 120 s", async () => {
    const p = proposal();
    const { app, asked } = server([p]);
    const res = await post(app, p.id);
    expect(res.statusCode).toBe(200);
    expect(res.headers["cache-control"]).toBe("no-store");
    const move = PreparedStakeMoveSchema.parse(res.json());
    expect(move.network).toBe("mainnet");
    expect(move.params).toEqual({
      holder: "0.0.1234",
      targetNodeId: 35,
      submitNodeAccountId: "0.0.38",
      validStart: { seconds: MORNING.getTime() / 1000 - 10, nanos: 0 },
      validDurationSeconds: 120,
      maxFeeTinybar: "10000000",
      memo: "restaker:move:pd20792-0_0_1234",
    });
    expect(move.bytes).toBe(buildStakeMove(move.params));
    expect(move.expiresAt).toBe("2026-12-05T14:11:50.000Z");
    expect(move.expiresAt).toBe(stakeMoveExpiresAt(move.params));
    expect(
      stakeMoveProblems(
        move,
        { network: "mainnet", holder: "0.0.1234", targetNodeId: 35, memo: move.params.memo },
        MORNING,
      ),
    ).toEqual([]);
    expect(asked).toEqual([20792]);
  });

  it("builds new bytes on every call (never cached or stored)", async () => {
    let t = MORNING.getTime();
    const { app } = server([proposal()], { now: () => new Date((t += 7)) });
    const a = (await post(app, "pd20792-0_0_1234")).json<PreparedStakeMove>();
    const b = (await post(app, "pd20792-0_0_1234")).json<PreparedStakeMove>();
    expect(a.transactionId).not.toBe(b.transactionId);
    expect(a.bytes).not.toBe(b.bytes);
  });

  it("also builds for a signed proposal (the holder signs again after a wallet error)", async () => {
    const { app } = server([proposal({ state: "signed" })]);
    expect((await post(app, "pd20792-0_0_1234")).statusCode).toBe(200);
  });

  it("takes the submit node's account from the live mirror node list when it has one", async () => {
    // Recorded real testnet node list; node 6 is 0.0.9 there and in the mainnet snapshot.
    const mirror = new Mirror([{ name: "replay", baseUrl: "https://testnet.mirrornode.hedera.com" }], {
      fetch: replayTestnetNodes().fetch,
    });
    const { app } = server([proposal({ toNode: 6 })], { network: "testnet", mirror });
    const res = await post(app, "pd20792-0_0_1234");
    expect(res.statusCode).toBe(200);
    const move = res.json<PreparedStakeMove>();
    expect(move.network).toBe("testnet");
    expect(move.params.submitNodeAccountId).toBe("0.0.9");
  });
});

describe("POST /v1/proposals/:id/tx refuses", () => {
  it("an unknown proposal with 404 and a malformed ID with 400", async () => {
    const { app } = server([proposal()]);
    const unknown = await post(app, "pd20792-0_0_9999");
    expect(unknown.statusCode).toBe(404);
    expect(unknown.json()).toEqual({ error: "not_found" });
    expect(unknown.headers["cache-control"]).toBe("no-store");
    for (const bad of ["0.0.1234", "v1", "x".repeat(65)]) {
      const res = await post(app, bad);
      expect(res.statusCode).toBe(400);
      expect(res.json()).toMatchObject({ error: "invalid_request" });
    }
  });

  it.each<ProposalState>(["executed", "expired", "rejected", "failed"])(
    "a %s proposal with 409",
    async (state) => {
      const { app } = server([proposal({ state })]);
      const res = await post(app, "pd20792-0_0_1234");
      expect(res.statusCode).toBe(409);
      expect(res.json()).toEqual({ error: "proposal_not_open", state, message: `proposal is ${state}` });
    },
  );

  it("a proposal past its expires_at with 409", async () => {
    const { app } = server([proposal({ expiresAt: new Date("2026-12-05T14:10:00.000Z") })]);
    const res = await post(app, "pd20792-0_0_1234");
    expect(res.statusCode).toBe(409);
    expect(res.json()).toEqual({
      error: "proposal_expired",
      message: "proposal expired at 2026-12-05T14:10:00.000Z",
    });
  });

  it("from 23:45:00 UTC with 409 signing_closed, and builds up to 23:44:59.999", async () => {
    const late = proposal({ expiresAt: new Date("2026-12-06T00:00:00.000Z") });
    const before = server([late], { at: new Date("2026-12-05T23:44:59.999Z") });
    expect((await post(before.app, late.id)).statusCode).toBe(200);
    for (const at of ["2026-12-05T23:45:00.000Z", "2026-12-05T23:59:59.999Z"]) {
      const after = server([late], { at: new Date(at) });
      const res = await post(after.app, late.id);
      expect(res.statusCode).toBe(409);
      expect(res.json()).toMatchObject({ error: "signing_closed" });
    }
  });

  it("a target that is already full in the latest snapshot with 409 no_room", async () => {
    // Node 0 (0.0.3) has 453.7M HBAR rewarded against a 450M cap.
    const { app } = server([proposal({ toNode: 0 })]);
    const res = await post(app, "pd20792-0_0_1234");
    expect(res.statusCode).toBe(409);
    expect(res.json()).toEqual({
      error: "no_room",
      message: "node 0 has room for 0 HBAR, the move needs 1000000",
    });
  });

  it("a target whose room Restaker's committed moves already used, with 409 no_room", async () => {
    // Node 38 (0.0.41): 397.06M HBAR rewarded, 405M usable after the 10% buffer: about 7.9M HBAR room.
    const p = proposal({ toNode: 38, stake: 5_000_000n * HBAR });
    expect((await post(server([p]).app, p.id)).statusCode).toBe(200);

    const committed: StakeMove[] = [{ from: 5, to: 38, stake: 4_000_000n * HBAR }];
    const { app } = server([p], { committedMoves: async () => committed });
    const res = await post(app, p.id);
    expect(res.statusCode).toBe(409);
    expect(res.json()).toEqual({
      error: "no_room",
      message: moveRoomProblem(snapshot, committed, 38, p.stake),
    });
    expect(res.json<{ message: string }>().message).toMatch(
      /^node 38 has room for 39\d{5} HBAR, the move needs 5000000$/,
    );

    // A committed move off the target frees room again.
    const freed: StakeMove[] = [...committed, { from: 38, to: 35, stake: 10_000_000n * HBAR }];
    const ok = server([p], { committedMoves: async () => freed });
    expect((await post(ok.app, p.id)).statusCode).toBe(200);
  });

  it("a proposal store failure with 503 state_unavailable, without internal details", async () => {
    const { app } = server([], {
      proposals: {
        get: async () => {
          throw new Error('Failed query: select "id" from "proposals"');
        },
      },
    });
    const res = await post(app, "AAAAAAAAAAAAAAAAAAAAAA");
    expect(res.statusCode).toBe(503);
    expect(res.json()).toEqual({ error: "state_unavailable" });
  });

  it("asks for the period's committed moves without the proposal being built", async () => {
    const p = proposal({ toNode: 38, stake: 5_000_000n * HBAR });
    const calls: [number, string | undefined][] = [];
    const { app } = server([p], {
      committedMoves: async (pd, excludeId) => {
        calls.push([pd, excludeId]);
        return [];
      },
    });
    expect((await post(app, p.id)).statusCode).toBe(200);
    expect(calls).toEqual([[p.pd, p.id]]);
  });

  it("a target that is not in the latest snapshot with 409 no_room", async () => {
    const { app } = server([proposal({ toNode: 2 })]);
    const res = await post(app, "pd20792-0_0_1234");
    expect(res.statusCode).toBe(409);
    expect(res.json()).toEqual({ error: "no_room", message: "node 2 is not in the latest snapshot" });
  });

  it("with 503 when the snapshot, the committed moves or the mirror cannot be read", async () => {
    const noSnap = server([proposal()], {
      latestSnapshot: async () => {
        throw new Error("db down");
      },
    });
    expect((await post(noSnap.app, "pd20792-0_0_1234")).json()).toEqual({ error: "state_unavailable" });

    const mirror = new Mirror([{ name: "replay", baseUrl: "https://testnet.mirrornode.hedera.com" }], {
      fetch: replayTestnetNodes({ failWith: 503 }).fetch,
      retry: { sleep: async () => undefined },
    });
    const noMirror = server([proposal({ toNode: 6 })], { network: "testnet", mirror });
    const res = await post(noMirror.app, "pd20792-0_0_1234");
    expect(res.statusCode).toBe(503);
    expect(res.json()).toEqual({ error: "mirror_unavailable" });
  });

  it("a target the network's mirror does not list with 422", async () => {
    const mirror = new Mirror([{ name: "replay", baseUrl: "https://testnet.mirrornode.hedera.com" }], {
      fetch: replayTestnetNodes().fetch,
    });
    // Node 35 is in the mainnet snapshot but not in the testnet node list.
    const { app } = server([proposal()], { network: "testnet", mirror });
    const res = await post(app, "pd20792-0_0_1234");
    expect(res.statusCode).toBe(422);
    expect(res.json()).toMatchObject({ error: "unknown_node" });
  });

  it("a proposal whose holder is not a canonical account ID with 500, never with bytes", async () => {
    const { app } = server([proposal({ accountId: "0.0.01234" })]);
    const res = await post(app, "pd20792-0_0_1234");
    expect(res.statusCode).toBe(500);
    expect(res.json()).toEqual({ error: "build_failed" });
  });
});
