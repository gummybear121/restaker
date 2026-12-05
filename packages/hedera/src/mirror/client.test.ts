import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { periodRoutes, startReplayServer, type ReplayServer } from "../../test/replay-server.ts";
import { MirrorHttpError, mirrorGet, mirrorGetAllPages, nextLink } from "./client.ts";

let server: ReplayServer;
const routes = periodRoutes(20792);
beforeAll(async () => {
  server = await startReplayServer(routes);
});
afterAll(() => server.close());

const src = () => ({ name: "replay", baseUrl: server.baseUrl });

describe("mirrorGet", () => {
  it("returns the body byte-for-byte", async () => {
    const res = await mirrorGet(src(), "/api/v1/network/stake");
    expect(res.text).toBe(routes.get("/api/v1/network/stake"));
    expect(res.source).toBe("replay");
    expect(res.status).toBe(200);
  });

  it("throws a non-retryable error on 404", async () => {
    const err = await mirrorGet(src(), "/api/v1/nope").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(MirrorHttpError);
    expect((err as MirrorHttpError).retryable).toBe(false);
  });

  it("marks 429 retryable and reads Retry-After in seconds", async () => {
    server.fail("/api/v1/network/stake", { status: 429, headers: { "retry-after": "2" } });
    const err = (await mirrorGet(src(), "/api/v1/network/stake").catch((e: unknown) => e)) as MirrorHttpError;
    expect(err.retryable).toBe(true);
    expect(err.retryAfterMs).toBe(2000);
  });

  it("refuses paths outside /api/v1/", async () => {
    await expect(mirrorGet(src(), "/health")).rejects.toThrow(/must start with/);
  });
});

describe("mirrorGetAllPages", () => {
  it("follows links.next across both real /network/nodes pages", async () => {
    const pages = await mirrorGetAllPages((p) => mirrorGet(src(), p), "/api/v1/network/nodes?limit=25");
    expect(pages).toHaveLength(2);
    expect(nextLink(pages[1]?.text ?? "")).toBeNull();
  });

  it("detects a pagination loop", async () => {
    const loop = {
      ...(await mirrorGet(src(), "/api/v1/network/stake")),
      text: '{"links":{"next":"/api/v1/x"}}',
    };
    await expect(mirrorGetAllPages(async () => loop, "/api/v1/x")).rejects.toThrow(/loop/);
  });
});
