import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  AccountSchema,
  buildSnapshot,
  checkAccount,
  nodeHealth,
  parseMirrorJson,
  toWire,
} from "@restaker/core";
import { Mirror } from "@restaker/hedera";
import { MAINNET_PD_20792_DIR } from "../test/fixture-paths.ts";
import { replayRecorded, replayTestnetNodes } from "../test/replay-fetch.ts";
import { buildServer } from "./server.ts";

// Real mainnet responses of period 20792, fetched 2026-12-05 14:03–14:08 UTC.
const DIR = MAINNET_PD_20792_DIR;
const read = (f: string) => readFileSync(join(DIR, f), "utf8");
const engineSnapshot = buildSnapshot(read("network-stake.json"), [
  read("network-nodes-1.json"),
  read("network-nodes-2.json"),
]);
const RECORDED_AT = new Date("2026-12-05T14:10:00Z");

function server(opts: { failWith?: number; at?: () => Date; checkFailWith?: number } = {}) {
  const replay = replayRecorded(
    DIR,
    opts.checkFailWith === undefined ? {} : { failWith: opts.checkFailWith },
  );
  const mk = (f: typeof fetch, baseUrl: string) =>
    new Mirror([{ name: "replay", baseUrl }], { fetch: f, retry: { sleep: async () => undefined } });
  const app = buildServer({
    network: "testnet",
    mirror: mk(replayTestnetNodes().fetch, "https://testnet.mirrornode.hedera.com"),
    checkMirror: mk(replay.fetch, "https://mainnet-public.mirrornode.hedera.com"),
    now: opts.at ?? (() => RECORDED_AT),
  });
  return { app, log: replay.log };
}

describe("GET /v1/mainnet/accounts/:id/check on real mainnet data", () => {
  it.each(["0.0.10223690", "0.0.10928850"])(
    "golden numbers: %s equals the engine's checkAccount",
    async (id) => {
      const { app } = server();
      const res = await app.inject(`/v1/mainnet/accounts/${id}/check`);
      expect(res.statusCode).toBe(200);
      const account = AccountSchema.parse(parseMirrorJson(read(`account-${id}.json`)));
      const body = res.json<{ snapshot: Record<string, unknown>; result: unknown }>();
      expect(body.result).toEqual(toWire(checkAccount(account, engineSnapshot)));
      expect(body.snapshot).toMatchObject({
        network: "mainnet",
        period: 20792,
        date: "2026-12-05",
        current: true,
      });
    },
  );

  it("the removed-node account: earning 0, loses its whole R, phantom pending reward", async () => {
    const { app } = server();
    const r = (await app.inject("/v1/mainnet/accounts/0.0.10223690/check")).json<{
      result: Record<string, unknown>;
    }>().result;
    expect(r).toMatchObject({
      segment: "removed",
      stakedNodeId: 27,
      currentRate: "0",
      networkRate: "4967",
      verdict: "move",
    });
    expect(r["lossPerYear"]).toBe((1_074_882n * 4967n * 365n).toString());
    expect(r["switchCost"]).toBe("0");
  });

  it("fetches the snapshot once and reuses it for later checks", async () => {
    const { app, log } = server();
    await app.inject("/v1/mainnet/accounts/0.0.10223690/check");
    await app.inject("/v1/mainnet/accounts/0.0.10928850/check");
    expect(log.filter((p) => p === "/api/v1/network/stake")).toHaveLength(1);
  });

  it.each(["10223690", "0.0.010223690", "0.0.0", "1.0.5", "0.0.1/../800"])(
    "rejects %s as an account ID",
    async (id) => {
      const res = await server().app.inject(`/v1/mainnet/accounts/${encodeURIComponent(id)}/check`);
      expect(res.statusCode).toBe(400);
      expect(res.json()).toMatchObject({ error: "invalid_account_id" });
    },
  );

  it("answers 404 when every mirror source says the account does not exist", async () => {
    const res = await server().app.inject("/v1/mainnet/accounts/0.0.999999999/check");
    expect(res.statusCode).toBe(404);
    expect(res.json()).toMatchObject({ error: "account_not_found" });
  });

  it("answers 503 when the mirror fails", async () => {
    const res = await server({ checkFailWith: 503 }).app.inject("/v1/mainnet/accounts/0.0.10223690/check");
    expect(res.statusCode).toBe(503);
    expect(res.json()).toEqual({ error: "mirror_unavailable" });
  });
});

describe("GET /v1/mainnet/nodes on real mainnet data", () => {
  it("golden numbers: the rows equal the engine's nodeHealth", async () => {
    const res = await server().app.inject("/v1/mainnet/nodes");
    expect(res.statusCode).toBe(200);
    expect(res.headers["cache-control"]).toBe("public, max-age=60");
    const body = res.json<{ rows: { nodeId: number; flags: string[]; rate: string }[] }>();
    expect(body).toMatchObject(toWire(nodeHealth(engineSnapshot)));
    expect(body.rows).toHaveLength(31);
    const over = body.rows.filter((r) => r.flags.includes("over-cap")).map((r) => r.nodeId);
    expect(over).toEqual([0, 1, 5, 12, 20, 31]); // 0.0.3, 0.0.4, 0.0.8, 0.0.15 (100.0%), 0.0.23, 0.0.34
    expect(body.rows.find((r) => r.nodeId === 20)?.rate).toBe("2401");
  });

  it("marks the snapshot as not current once the UTC day has rolled over", async () => {
    const res = await server({ at: () => new Date("2026-12-06T00:02:00Z") }).app.inject("/v1/mainnet/nodes");
    expect(res.json()).toMatchObject({ snapshot: { period: 20792, current: false } });
  });

  it("keeps serving the last good snapshot when a refresh fails", async () => {
    let t = RECORDED_AT.getTime();
    let fail = false;
    const replay = replayRecorded(DIR);
    const flaky: typeof fetch = (input, init) =>
      fail ? Promise.resolve(new Response("{}", { status: 503 })) : replay.fetch(input, init);
    const app = buildServer({
      network: "testnet",
      mirror: new Mirror([{ name: "t", baseUrl: "https://testnet.mirrornode.hedera.com" }], { fetch: flaky }),
      checkMirror: new Mirror([{ name: "m", baseUrl: "https://mainnet-public.mirrornode.hedera.com" }], {
        fetch: flaky,
        retry: { sleep: async () => undefined },
      }),
      now: () => new Date(t),
    });
    expect((await app.inject("/v1/mainnet/nodes")).statusCode).toBe(200);
    fail = true;
    t += 10 * 60_000;
    const res = await app.inject("/v1/mainnet/nodes");
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ snapshot: { fetchedAt: RECORDED_AT.toISOString() } });
  });

  it("is absent when no mainnet mirror is configured", async () => {
    const app = buildServer({
      network: "testnet",
      mirror: new Mirror([{ name: "t", baseUrl: "https://testnet.mirrornode.hedera.com" }], {
        fetch: replayTestnetNodes().fetch,
      }),
    });
    expect((await app.inject("/v1/mainnet/nodes")).statusCode).toBe(404);
  });
});
