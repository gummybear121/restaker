import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { PreparedStakeMove, StakeMoveIntent } from "@restaker/core";
import { Mirror, publicMirror } from "@restaker/hedera";
import { buildStakeMove } from "@restaker/hedera";
import { MOVE_FIXTURE } from "../test/fixture-paths.ts";
import { replayTestnetNodes } from "../test/replay-fetch.ts";
import { loadApiConfig } from "./config.ts";
import { buildServer } from "./server.ts";

interface MoveFixture {
  recordedAt: string;
  request: StakeMoveIntent;
  prepared: PreparedStakeMove;
}
const fixture = JSON.parse(readFileSync(MOVE_FIXTURE, "utf8")) as MoveFixture;

function server(opts: { failWith?: number; at?: Date } = {}) {
  const replay = replayTestnetNodes(opts);
  const mirror = new Mirror([{ name: "replay", baseUrl: "https://testnet.mirrornode.hedera.com" }], {
    fetch: replay.fetch,
    retry: { sleep: async () => undefined },
  });
  const at = opts.at ?? new Date(fixture.recordedAt);
  return { app: buildServer({ network: "testnet", mirror, now: () => at }), log: replay.log };
}

const prepare = (app: ReturnType<typeof server>["app"], payload: unknown) =>
  app.inject({ method: "POST", url: "/v1/moves/prepare", payload: payload as Record<string, unknown> });

describe("POST /v1/moves/prepare: drift against the committed fixture", () => {
  it("SDK 2.90.1 still builds the fixture's bytes from the fixture's params", () => {
    expect(buildStakeMove(fixture.prepared.params)).toBe(fixture.prepared.bytes);
  });

  it("the route answers the recorded request exactly as recorded", async () => {
    const { app, log } = server();
    const res = await prepare(app, fixture.request);
    expect(res.statusCode).toBe(200);
    expect(res.headers["cache-control"]).toBe("no-store");
    expect(res.json()).toEqual(fixture.prepared);
    expect(log).toEqual(["/api/v1/network/nodes?limit=25"]);
  });
});

describe("POST /v1/moves/prepare: validation", () => {
  it("submits through the target node's own account", async () => {
    const { app } = server();
    const res = await prepare(app, { ...fixture.request, targetNodeId: 0 });
    expect(res.statusCode).toBe(200);
    expect((res.json() as PreparedStakeMove).params.submitNodeAccountId).toBe("0.0.3");
  });

  it("refuses a node that is not in the mirror's node list", async () => {
    const { app } = server();
    const res = await prepare(app, { ...fixture.request, targetNodeId: 7 });
    expect(res.statusCode).toBe(422);
    expect(res.json()).toMatchObject({ error: "unknown_node", nodeIds: [0, 1, 2, 3, 4, 5, 6] });
  });

  it("refuses a move for another network", async () => {
    const { app } = server();
    const res = await prepare(app, { ...fixture.request, network: "mainnet" });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ error: "wrong_network" });
  });

  it.each([
    ["an alias instead of an account ID", { holder: "0x00000000000000000000000000000000000004d2" }],
    ["a non-canonical account ID", { holder: "0.0.01234" }],
    ["a negative node", { targetNodeId: -1 }],
    ["a fractional node", { targetNodeId: 1.5 }],
    ["an extra field", { maxFeeTinybar: "1" }],
  ])("refuses %s", async (_label, change) => {
    const { app } = server();
    const res = await prepare(app, { ...fixture.request, ...change });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ error: "invalid_request" });
  });

  it("answers 503 when no mirror source can list the nodes", async () => {
    const { app } = server({ failWith: 503 });
    const res = await prepare(app, fixture.request);
    expect(res.statusCode).toBe(503);
    expect(res.json()).toEqual({ error: "mirror_unavailable" });
  });

  it("builds a fresh move at the current clock", async () => {
    const at = new Date("2026-12-05T21:00:00.500Z");
    const { app } = server({ at });
    const res = await prepare(app, fixture.request);
    const p = res.json() as PreparedStakeMove;
    expect(p.params.validStart).toEqual({ seconds: 1796504390, nanos: 500_000_000 });
    expect(p.expiresAt).toBe("2026-12-05T21:02:50.500Z");
    expect(p.bytes).not.toBe(fixture.prepared.bytes);
  });
});

describe("loadApiConfig", () => {
  it("defaults to testnet with the public testnet mirror as the last source", () => {
    const c = loadApiConfig({});
    expect(c.network).toBe("testnet");
    expect(c.mirrorSources.map((s) => s.name)).toEqual(["public-testnet"]);
    expect(c.port).toBe(3001);
  });

  it("keeps listed sources first and appends the network's public mirror", () => {
    const c = loadApiConfig({
      RESTAKER_NETWORK: "mainnet",
      API_MIRROR_SOURCES: JSON.stringify([{ name: "hgraph", baseUrl: "https://example.invalid" }]),
    });
    expect(c.mirrorSources.map((s) => s.name)).toEqual(["hgraph", "public-mainnet"]);
  });
});

describe("error handler", () => {
  it("answers an unexpected error with 500 internal_error and no internal details", async () => {
    const app = buildServer({
      network: "testnet",
      mirror: new Mirror([publicMirror("testnet")]),
      hardening: false,
    });
    app.get("/boom", async () => {
      throw new Error('Failed query: select "secret" from "proposals"');
    });
    const res = await app.inject({ method: "GET", url: "/boom" });
    expect(res.statusCode).toBe(500);
    expect(res.json()).toEqual({ error: "internal_error" });
  });

  it("keeps client errors such as a malformed JSON body as 4xx with their message", async () => {
    const app = buildServer({
      network: "testnet",
      mirror: new Mirror([publicMirror("testnet")]),
      hardening: false,
    });
    const res = await app.inject({
      method: "POST",
      url: "/v1/moves/prepare",
      headers: { "content-type": "application/json" },
      payload: "{not json",
    });
    expect(res.statusCode).toBe(400);
    expect(res.json<{ error: string }>().error).toBe("FST_ERR_CTP_INVALID_JSON_BODY");
  });
});
