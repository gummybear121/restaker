import { describe, expect, it } from "vitest";
import { hardeningEnv, parseRateLimit } from "./env.ts";
import { createRateLimiter } from "./rate-limit.ts";

describe("hardeningEnv", () => {
  it("defaults: no overrides, 20 RPS mirror budget, 30 s check cache, no trusted proxy", () => {
    expect(hardeningEnv({})).toEqual({
      rateLimits: {},
      mirror: { rps: 20 },
      checkCacheTtlMs: 30_000,
      trustProxy: false,
    });
  });

  it("parses every setting", () => {
    const env = hardeningEnv({
      API_RATE_LIMITS: JSON.stringify({ check: "45/min", auth: "2/s", moves: 12, default: "1000/h" }),
      API_MIRROR_RPS: "15",
      API_MIRROR_BURST: "30",
      API_CHECK_CACHE_TTL_MS: "10000",
      API_TRUST_PROXY: "10.0.0.0/8, 127.0.0.1",
      API_REQUEST_TIMEOUT_MS: "5000",
      API_HANDLER_TIMEOUT_MS: "20000",
    });
    expect(env).toEqual({
      rateLimits: {
        check: { limit: 45, windowMs: 60_000 },
        auth: { limit: 2, windowMs: 1_000 },
        moves: { limit: 12, windowMs: 60_000 },
        default: { limit: 1_000, windowMs: 3_600_000 },
      },
      mirror: { rps: 15, burst: 30 },
      checkCacheTtlMs: 10_000,
      trustProxy: "10.0.0.0/8, 127.0.0.1",
      requestTimeoutMs: 5_000,
      handlerTimeoutMs: 20_000,
    });
    // The parsed limits are accepted by the limiter as is.
    expect(() => createRateLimiter({ limits: env.rateLimits, mirror: env.mirror })).not.toThrow();
    expect(hardeningEnv({ API_TRUST_PROXY: "true" }).trustProxy).toBe(true);
    expect(hardeningEnv({ API_TRUST_PROXY: "false" }).trustProxy).toBe(false);
  });

  it("rejects malformed values", () => {
    expect(() => parseRateLimit("30 per minute")).toThrow(/N\/s/);
    expect(() => parseRateLimit("30/day")).toThrow();
    expect(() => hardeningEnv({ API_MIRROR_RPS: "0" })).toThrow();
    expect(() => hardeningEnv({ API_TRUST_PROXY: "1" })).toThrow(/hop count/);
    expect(() => hardeningEnv({ API_RATE_LIMITS: "{" })).toThrow();
    expect(() => hardeningEnv({ API_RATE_LIMITS: '{"check": -1}' })).toThrow();
  });
});
