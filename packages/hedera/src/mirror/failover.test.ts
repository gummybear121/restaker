import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { periodRoutes, startReplayServer, type ReplayServer } from "../../test/replay-server.ts";
import { AllSourcesFailedError, Mirror } from "./failover.ts";

let primary: ReplayServer;
let fallback: ReplayServer;
const routes = periodRoutes(20792);
const PAGE1 = "/api/v1/network/nodes?limit=25";
const PAGE2 = "/api/v1/network/nodes?limit=25&node.id=gt:35";
const fast = { maxAttempts: 2, sleep: async () => undefined };

beforeAll(async () => {
  primary = await startReplayServer(routes);
  fallback = await startReplayServer(routes);
});
afterAll(async () => {
  await primary.close();
  await fallback.close();
});

const mirror = (onFailover?: (i: { from: string }) => void) =>
  new Mirror(
    [
      { name: "primary", baseUrl: primary.baseUrl },
      { name: "fallback", baseUrl: fallback.baseUrl },
    ],
    { retry: fast, ...(onFailover ? { onFailover } : {}) },
  );

describe("Mirror failover", () => {
  it("uses the primary when healthy", async () => {
    const res = await mirror().get("/api/v1/network/stake");
    expect(res.source).toBe("primary");
  });

  it("falls back after the primary exhausts its retries", async () => {
    primary.fail("/api/v1/network/stake", { status: 503 }, { status: 503 });
    const events: string[] = [];
    const res = await mirror((e) => events.push(e.from)).get("/api/v1/network/stake");
    expect(res.source).toBe("fallback");
    expect(res.text).toBe(routes.get("/api/v1/network/stake"));
    expect(events).toEqual(["primary"]);
  });

  it("restarts pagination on the fallback instead of mixing sources", async () => {
    primary.fail(PAGE2, { status: 500 }, { status: 500 });
    const before = fallback.log.length;
    const pages = await mirror().getAllPages(PAGE1);
    expect(pages.map((p) => p.source)).toEqual(["fallback", "fallback"]);
    expect(fallback.log.slice(before)).toEqual([PAGE1, PAGE2]);
  });

  it("reports every source's error when all fail", async () => {
    primary.fail("/api/v1/network/stake", { status: 500 }, { status: 500 });
    fallback.fail("/api/v1/network/stake", { status: 500 }, { status: 500 });
    const err = await mirror()
      .get("/api/v1/network/stake")
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AllSourcesFailedError);
    expect((err as AllSourcesFailedError).errors.map((e) => e.source)).toEqual(["primary", "fallback"]);
  });
});
