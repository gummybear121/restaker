import Fastify from "fastify";
import { describe, expect, it } from "vitest";
import { Mirror } from "@restaker/hedera";
import { buildServer } from "../server.ts";
import { registerHardening, SECURITY_HEADERS, serverLimits } from "./index.ts";

const EXPECTED = {
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "x-frame-options": "DENY",
  "cross-origin-resource-policy": "same-site",
};

describe("security headers", () => {
  it("are on success, 404, 400, 429 and thrown-error responses, with no x-powered-by", async () => {
    const app = Fastify();
    registerHardening(app, { rateLimit: { mirror: false, fallback: { limit: 2, windowMs: 60_000 } } });
    app.get("/ok", async (_req, reply) => {
      void reply.header("x-powered-by", "something");
      return { ok: true };
    });
    app.post("/json", async () => ({ ok: true }));
    app.get("/boom", async () => {
      throw new Error("boom");
    });

    const responses = [
      await app.inject("/ok"),
      await app.inject("/nope"),
      await app.inject({
        method: "POST",
        url: "/json",
        headers: { "content-type": "application/json" },
        payload: "{",
        remoteAddress: "10.9.9.9",
      }),
      await app.inject({ url: "/boom", remoteAddress: "10.9.9.9" }),
      await app.inject({ url: "/ok", remoteAddress: "10.9.9.9" }), // third from this IP: 429
    ];
    expect(responses.map((r) => r.statusCode)).toEqual([200, 404, 400, 500, 429]);
    for (const res of responses) {
      expect(res.headers).toMatchObject(EXPECTED);
      expect(res.headers["content-security-policy"]).toBe(SECURITY_HEADERS["content-security-policy"]);
      expect(res.headers["x-powered-by"]).toBeUndefined();
    }
  });

  it("leave a header the route set alone, and can be overridden or dropped", async () => {
    const app = Fastify();
    registerHardening(app, {
      rateLimit: false,
      headers: { headers: { "content-security-policy": false, "permissions-policy": "interest-cohort=()" } },
    });
    app.get("/embed", async (_req, reply) => {
      void reply.header("cross-origin-resource-policy", "cross-origin");
      return {};
    });
    const res = await app.inject("/embed");
    expect(res.headers["cross-origin-resource-policy"]).toBe("cross-origin");
    expect(res.headers["x-frame-options"]).toBe("DENY");
    expect(res.headers["permissions-policy"]).toBe("interest-cohort=()");
    expect(res.headers["content-security-policy"]).toBeUndefined();
  });

  it("apply to buildServer's routes when registered after them", async () => {
    const mirror = new Mirror([{ name: "unused", baseUrl: "https://testnet.mirrornode.hedera.com" }], {
      fetch: () => Promise.reject(new Error("no network in this test")),
    });
    const app = buildServer({ network: "testnet", mirror });
    registerHardening(app, { rateLimit: { fallback: { limit: 1, windowMs: 60_000 } } });
    const first = await app.inject("/v1/health");
    expect(first.statusCode).toBe(200);
    expect(first.headers).toMatchObject(EXPECTED);
    expect((await app.inject("/v1/health")).statusCode).toBe(429);
  });
});

describe("serverLimits", () => {
  it("defaults: 4 KiB bodies, 10 s to receive a request, 30 s handler deadline", () => {
    expect(serverLimits()).toEqual({ bodyLimit: 4_096, requestTimeout: 10_000, handlerTimeout: 30_000 });
    expect(
      serverLimits({
        bodyLimit: 1_024,
        keepAliveTimeoutMs: 75_000,
        trustProxy: "10.0.0.0/8",
        maxParamLength: 64,
      }),
    ).toEqual({
      bodyLimit: 1_024,
      requestTimeout: 10_000,
      handlerTimeout: 30_000,
      keepAliveTimeout: 75_000,
      maxParamLength: 64,
      trustProxy: "10.0.0.0/8",
    });
    expect(() => serverLimits({ bodyLimit: -1 })).toThrow(/bodyLimit/);
  });

  it("Fastify enforces them: 413 past the body limit, 503 past the handler deadline", async () => {
    const app = Fastify(serverLimits({ bodyLimit: 64, handlerTimeoutMs: 50 }));
    app.post("/echo", async (req) => req.body);
    app.get("/slow", () => new Promise((resolve) => setTimeout(() => resolve({ late: true }), 1_000)));
    const big = await app.inject({ method: "POST", url: "/echo", payload: { pad: "x".repeat(100) } });
    expect(big.statusCode).toBe(413);
    const small = await app.inject({ method: "POST", url: "/echo", payload: { pad: "x" } });
    expect(small.statusCode).toBe(200);
    const slow = await app.inject("/slow");
    expect(slow.statusCode).toBe(503);
    expect(slow.json()).toMatchObject({ code: "FST_ERR_HANDLER_TIMEOUT" });
  });

  it("trustProxy makes req.ip, and so the rate-limit key, the forwarded client", async () => {
    const app = Fastify(serverLimits({ trustProxy: "10.0.0.0/8" }));
    registerHardening(app, { rateLimit: { fallback: { limit: 1, windowMs: 60_000 } } });
    app.get("/ip", async (req) => ({ ip: req.ip }));
    const via = (client: string) =>
      app.inject({ url: "/ip", remoteAddress: "10.0.0.1", headers: { "x-forwarded-for": client } });
    expect((await via("198.51.100.1")).json()).toEqual({ ip: "198.51.100.1" });
    expect((await via("198.51.100.2")).statusCode).toBe(200); // same proxy, different client
    expect((await via("198.51.100.1")).statusCode).toBe(429);
    // A peer outside the trusted range cannot choose its key by sending x-forwarded-for.
    const direct = await app.inject({
      url: "/ip",
      remoteAddress: "203.0.113.50",
      headers: { "x-forwarded-for": "198.51.100.9" },
    });
    expect(direct.json()).toEqual({ ip: "203.0.113.50" });
  });
});
