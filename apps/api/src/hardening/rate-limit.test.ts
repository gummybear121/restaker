import Fastify from "fastify";
import { describe, expect, it } from "vitest";
import { registerHardening } from "./index.ts";
import type { RateLimitOptions } from "./rate-limit.ts";
import { BucketStore, clientKey, CHECK_ROUTE, createRateLimiter, perMinute } from "./rate-limit.ts";

/** A clock the test moves by hand. */
function clock(start = Date.UTC(2026, 11, 6)) {
  let t = start;
  return { now: () => new Date(t), advance: (ms: number) => void (t += ms) };
}

/** An app with the API's route shapes and trivial handlers: the limiter only sees route patterns. */
function app(rateLimit: RateLimitOptions) {
  const a = Fastify();
  a.get("/v1/health", async () => ({ ok: true }));
  a.get("/v1/mainnet/nodes", async () => ({ nodes: [] }));
  a.get(CHECK_ROUTE, async () => ({ result: "ok" }));
  a.post("/v1/auth/challenge", async () => ({ challengeId: "c" }));
  a.post("/v1/auth/verify", async () => ({ token: "t" }));
  a.post("/v1/moves/prepare", async () => ({ bytes: "" }));
  registerHardening(a, { rateLimit });
  return a;
}

const check = (a: ReturnType<typeof app>, ip: string, id = "0.0.1234") =>
  a.inject({ method: "GET", url: `/v1/mainnet/accounts/${id}/check`, remoteAddress: ip });

describe("per-client token buckets", () => {
  it("a burst past the limit gets 429 with retry-after and the error body", async () => {
    const c = clock();
    const a = app({ now: c.now, mirror: false });
    for (let i = 0; i < 30; i++) expect((await check(a, "203.0.113.1")).statusCode).toBe(200);
    const res = await check(a, "203.0.113.1");
    expect(res.statusCode).toBe(429);
    // 30/min refills one token every 2 s.
    expect(res.headers["retry-after"]).toBe("2");
    expect(res.headers["cache-control"]).toBe("no-store");
    expect(res.json()).toMatchObject({ error: "rate_limited", retryAfterSeconds: 2 });
  });

  it("refills at limit / window: one token per 2 s for 30/min, the full burst after a minute", async () => {
    const c = clock();
    const a = app({ now: c.now, mirror: false });
    for (let i = 0; i < 30; i++) await check(a, "203.0.113.1");
    expect((await check(a, "203.0.113.1")).statusCode).toBe(429);
    c.advance(1_999);
    expect((await check(a, "203.0.113.1")).statusCode).toBe(429);
    c.advance(1);
    expect((await check(a, "203.0.113.1")).statusCode).toBe(200);
    expect((await check(a, "203.0.113.1")).statusCode).toBe(429);
    c.advance(60_000);
    for (let i = 0; i < 30; i++) expect((await check(a, "203.0.113.1")).statusCode).toBe(200);
    expect((await check(a, "203.0.113.1")).statusCode).toBe(429);
  });

  it("separate IPs have separate buckets", async () => {
    const c = clock();
    const a = app({ now: c.now, mirror: false });
    for (let i = 0; i < 30; i++) await check(a, "203.0.113.1");
    expect((await check(a, "203.0.113.1")).statusCode).toBe(429);
    expect((await check(a, "203.0.113.2")).statusCode).toBe(200);
  });

  it("route groups are independent: spent checks leave sign-in alone, and auth has its own 10/min", async () => {
    const c = clock();
    const a = app({ now: c.now, mirror: false });
    const ip = "203.0.113.7";
    for (let i = 0; i < 30; i++) await check(a, ip);
    expect((await check(a, ip)).statusCode).toBe(429);
    const challenge = () => a.inject({ method: "POST", url: "/v1/auth/challenge", remoteAddress: ip });
    for (let i = 0; i < 10; i++) expect((await challenge()).statusCode).toBe(200);
    const res = await challenge();
    expect(res.statusCode).toBe(429);
    expect(res.headers["retry-after"]).toBe("6"); // 10/min: a token every 6 s
    const prepare = () => a.inject({ method: "POST", url: "/v1/moves/prepare", remoteAddress: ip });
    for (let i = 0; i < 20; i++) expect((await prepare()).statusCode).toBe(200);
    expect((await prepare()).statusCode).toBe(429);
  });

  it("limits can be overridden by group name, and an unknown group name is refused", async () => {
    const c = clock();
    const a = app({ now: c.now, mirror: false, limits: { check: perMinute(2) } });
    expect((await check(a, "203.0.113.1")).statusCode).toBe(200);
    expect((await check(a, "203.0.113.1")).statusCode).toBe(200);
    expect((await check(a, "203.0.113.1")).statusCode).toBe(429);
    expect(() => createRateLimiter({ limits: { chek: perMinute(2) } })).toThrow(/unknown route group "chek"/);
    expect(() => createRateLimiter({ limits: { check: { limit: 0, windowMs: 1 } } })).toThrow(/check/);
  });

  it("unknown URLs fall in the default group, so 404 scanning is limited too", async () => {
    const c = clock();
    const a = app({ now: c.now, mirror: false, fallback: perMinute(3) });
    const probe = (n: number) => a.inject({ url: `/wp-admin/${n}`, remoteAddress: "198.51.100.9" });
    for (let i = 0; i < 3; i++) expect((await probe(i)).statusCode).toBe(404);
    expect((await probe(9)).statusCode).toBe(429);
  });

  it("IPv6 clients share a bucket per /64; IPv4-mapped addresses count as IPv4", async () => {
    expect(clientKey("2001:db8:1:2:aaaa::1")).toBe("2001:db8:1:2::/64");
    expect(clientKey("2001:db8:1:2:bbbb:cccc:dddd:eeee")).toBe("2001:db8:1:2::/64");
    expect(clientKey("2001:db8::1")).toBe("2001:db8:0:0::/64");
    expect(clientKey("::1")).toBe("0:0:0:0::/64");
    expect(clientKey("::ffff:203.0.113.5")).toBe("203.0.113.5");
    expect(clientKey("203.0.113.5")).toBe("203.0.113.5");
    expect(clientKey("not-an-ip")).toBe("not-an-ip");

    const c = clock();
    const a = app({ now: c.now, mirror: false, limits: { check: perMinute(1) } });
    expect((await check(a, "2001:db8:1:2::1")).statusCode).toBe(200);
    expect((await check(a, "2001:db8:1:2::ffff")).statusCode).toBe(429);
    expect((await check(a, "2001:db8:1:3::1")).statusCode).toBe(200);
  });
});

describe("global mirror budget", () => {
  it("caps total mirror-calling throughput across many IPs at the configured RPS", async () => {
    const c = clock();
    const a = app({ now: c.now, mirror: { rps: 20 } });
    let ok = 0;
    let limited = 0;
    // 100 distinct clients, each far under its own 30/min, all within one instant.
    for (let i = 0; i < 100; i++) {
      const res = await check(a, `10.0.${i >> 8}.${i & 255}`);
      if (res.statusCode === 200) ok++;
      else {
        limited++;
        expect(res.statusCode).toBe(429);
        expect(res.headers["retry-after"]).toBe("1");
        expect(res.json()).toMatchObject({ error: "rate_limited" });
      }
    }
    expect(ok).toBe(20); // the burst: one second's worth
    expect(limited).toBe(80);

    // Over 10 s of steady demand from fresh clients, admissions track 20 per second.
    let admitted = 0;
    for (let tick = 0; tick < 100; tick++) {
      c.advance(100);
      for (let j = 0; j < 10; j++) {
        if ((await check(a, `10.1.${tick}.${j}`)).statusCode === 200) admitted++;
      }
    }
    expect(admitted).toBe(200);
  });

  it("only mirror-calling routes use the global bucket", async () => {
    const c = clock();
    const a = app({ now: c.now, mirror: { rps: 1, burst: 1 } });
    expect((await check(a, "10.0.0.1")).statusCode).toBe(200);
    expect((await check(a, "10.0.0.2")).statusCode).toBe(429);
    // Cached reads and sign-in challenges do not call a mirror.
    expect((await a.inject({ url: "/v1/mainnet/nodes", remoteAddress: "10.0.0.3" })).statusCode).toBe(200);
    expect(
      (await a.inject({ method: "POST", url: "/v1/auth/challenge", remoteAddress: "10.0.0.3" })).statusCode,
    ).toBe(200);
    // Verify and prepare do.
    expect(
      (await a.inject({ method: "POST", url: "/v1/auth/verify", remoteAddress: "10.0.0.3" })).statusCode,
    ).toBe(429);
    expect(
      (await a.inject({ method: "POST", url: "/v1/moves/prepare", remoteAddress: "10.0.0.3" })).statusCode,
    ).toBe(429);
  });

  it("a client refused by its own bucket takes no global token", () => {
    const c = clock();
    const rl = createRateLimiter({
      now: c.now,
      mirror: { rps: 1, burst: 2 },
      limits: { check: perMinute(1) },
    });
    const route = { method: "GET", url: CHECK_ROUTE };
    expect(rl.admit("a", route)).toEqual({ ok: true, group: "check" });
    for (let i = 0; i < 5; i++) expect(rl.admit("a", route)).toMatchObject({ ok: false, scope: "client" });
    expect(rl.admit("b", route).ok).toBe(true);
    expect(rl.admit("c", route)).toMatchObject({ ok: false, scope: "mirror", retryAfterSeconds: 1 });
  });
});

describe("memory bound", () => {
  it("idle buckets are dropped once they would be full again", () => {
    const c = clock();
    const rl = createRateLimiter({ now: c.now, mirror: false });
    const route = { method: "GET", url: CHECK_ROUTE };
    for (let i = 0; i < 500; i++) rl.admit(`10.0.${i >> 8}.${i & 255}`, route);
    expect(rl.bucketCounts()["check"]).toBe(500);
    c.advance(60_000); // 30/min: a minute refills any bucket
    rl.admit("192.0.2.1", route);
    expect(rl.bucketCounts()["check"]).toBe(1);
  });

  it("buckets never exceed maxBucketsPerGroup; the least recently used goes first", () => {
    const c = clock();
    const rl = createRateLimiter({ now: c.now, mirror: false, maxBucketsPerGroup: 100 });
    const route = { method: "GET", url: CHECK_ROUTE };
    for (let i = 0; i < 10_000; i++) {
      rl.admit(`k${i}`, route);
      expect(rl.bucketCounts()["check"]).toBeLessThanOrEqual(100);
    }
    expect(rl.bucketCounts()["check"]).toBe(100);
  });

  it("BucketStore keeps recently used keys when it evicts", () => {
    const s = new BucketStore({ limit: 1, windowMs: 1_000 }, 2);
    s.take("a", 0);
    s.take("b", 1);
    expect(s.tokens("a", 2)).toBeLessThan(1);
    s.take("c", 2); // evicts the least recently used, "a"
    expect(s.size).toBe(2);
    expect(s.tokens("a", 2)).toBe(1);
    expect(s.tokens("b", 2)).toBeLessThan(1);
  });
});
