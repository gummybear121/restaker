import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { periodRoutes, startReplayServer, type ReplayServer } from "../../test/replay-server.ts";
import { MirrorHttpError, mirrorGet } from "./client.ts";
import { isTransient, withRetry } from "./retry.ts";

let server: ReplayServer;
const routes = periodRoutes(20792);
beforeAll(async () => {
  server = await startReplayServer(routes);
});
afterAll(() => server.close());

const STAKE = "/api/v1/network/stake";
const noJitter = () => 0.999_999;

describe("withRetry against the replay server", () => {
  it("recovers from 503, 502 and 429 and returns the real body", async () => {
    server.fail(STAKE, { status: 503 }, { status: 502 }, { status: 429 });
    const delays: number[] = [];
    const res = await withRetry(() => mirrorGet({ name: "r", baseUrl: server.baseUrl }, STAKE), {
      sleep: async (ms) => void delays.push(ms),
      random: noJitter,
      baseDelayMs: 100,
    });
    expect(res.text).toBe(routes.get(STAKE));
    expect(delays).toEqual([100, 200, 400]);
  });

  it("waits at least Retry-After", async () => {
    server.fail(STAKE, { status: 429, headers: { "retry-after": "3" } });
    const delays: number[] = [];
    await withRetry(() => mirrorGet({ name: "r", baseUrl: server.baseUrl }, STAKE), {
      sleep: async (ms) => void delays.push(ms),
      random: noJitter,
      baseDelayMs: 100,
    });
    expect(delays).toEqual([3000]);
  });

  it("gives up after maxAttempts and rethrows the last error", async () => {
    server.fail(STAKE, { status: 500 }, { status: 500 }, { status: 500 });
    const err = await withRetry(() => mirrorGet({ name: "r", baseUrl: server.baseUrl }, STAKE), {
      maxAttempts: 3,
      sleep: async () => undefined,
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(MirrorHttpError);
    expect((err as MirrorHttpError).status).toBe(500);
  });

  it("does not retry a 404", async () => {
    let calls = 0;
    await expect(
      withRetry(
        () => {
          calls += 1;
          return mirrorGet({ name: "r", baseUrl: server.baseUrl }, "/api/v1/missing");
        },
        { sleep: async () => undefined },
      ),
    ).rejects.toBeInstanceOf(MirrorHttpError);
    expect(calls).toBe(1);
  });

  it("retries a refused connection", async () => {
    const err = await withRetry(() => mirrorGet({ name: "dead", baseUrl: "http://127.0.0.1:9" }, STAKE), {
      maxAttempts: 2,
      sleep: async () => undefined,
    }).catch((e: unknown) => e);
    expect(isTransient(err)).toBe(true);
  });
});
