import { z } from "zod";
import { DEFAULT_CHECK_CACHE_TTL_MS } from "./cache.ts";
import type { RateLimit } from "./rate-limit.ts";
import { DEFAULT_MIRROR_RPS } from "./rate-limit.ts";

/**
 * Environment settings for the hardening layer, for config.ts to read alongside the rest:
 *
 * - API_RATE_LIMITS: JSON object of per-client limits by route group, each "N/s", "N/min" or "N/h"
 *   (or a bare number, per minute), e.g. {"check":"30/min","auth":"10/min","moves":"20/min"}.
 *   Groups: check, mainnet, auth, moves, and "default" for everything else. Unlisted groups keep
 *   their defaults.
 * - API_MIRROR_RPS: global budget for mirror-calling requests, per second. Default 20.
 * - API_MIRROR_BURST: that bucket's capacity. Default: one second's worth.
 * - API_CHECK_CACHE_TTL_MS: how long a checked account's mirror record is reused. Default 30,000.
 * - API_TRUST_PROXY: Fastify trustProxy: comma-separated proxy addresses/CIDRs (e.g. "10.0.0.0/8"),
 *   or "true" (only if nothing but the proxy can reach the port). Unset: false (req.ip is the TCP peer).
 *   A hop count is refused: Fastify 5.12.8 treats a numeric trustProxy as "trust nothing".
 * - API_REQUEST_TIMEOUT_MS, API_HANDLER_TIMEOUT_MS: see ServerLimits. Defaults 10,000 and 30,000.
 */
export interface HardeningEnv {
  rateLimits: Record<string, RateLimit>;
  mirror: { rps: number; burst?: number };
  checkCacheTtlMs: number;
  trustProxy: boolean | string;
  requestTimeoutMs?: number;
  handlerTimeoutMs?: number;
}

const UNIT_MS: Record<string, number> = {
  s: 1_000,
  sec: 1_000,
  min: 60_000,
  m: 60_000,
  h: 3_600_000,
  hour: 3_600_000,
};

export function parseRateLimit(spec: string | number): RateLimit {
  if (typeof spec === "number") return { limit: spec, windowMs: 60_000 };
  const m = /^\s*(\d+)\s*\/\s*([a-z]+)\s*$/.exec(spec);
  const unit = m?.[2] === undefined ? undefined : UNIT_MS[m[2]];
  if (!m?.[1] || unit === undefined) throw new Error(`bad rate limit "${spec}": use N/s, N/min or N/h`);
  return { limit: Number(m[1]), windowMs: unit };
}

const positiveInt = z.coerce.number().int().positive();

const Schema = z.object({
  API_RATE_LIMITS: z.string().optional(),
  API_MIRROR_RPS: z.coerce.number().positive().default(DEFAULT_MIRROR_RPS),
  API_MIRROR_BURST: positiveInt.optional(),
  API_CHECK_CACHE_TTL_MS: z.coerce.number().int().min(0).default(DEFAULT_CHECK_CACHE_TTL_MS),
  API_TRUST_PROXY: z.string().optional(),
  API_REQUEST_TIMEOUT_MS: positiveInt.optional(),
  API_HANDLER_TIMEOUT_MS: positiveInt.optional(),
});

function trustProxy(v: string | undefined): boolean | string {
  if (v === undefined || v === "" || v === "false") return false;
  if (v === "true") return true;
  if (/^\d+$/.test(v)) {
    throw new Error("API_TRUST_PROXY: give the proxy's addresses or CIDRs; Fastify ignores a hop count");
  }
  return v;
}

export function hardeningEnv(env: NodeJS.ProcessEnv = process.env): HardeningEnv {
  const e = Schema.parse(env);
  const raw = e.API_RATE_LIMITS
    ? z
        .record(z.string(), z.union([z.string(), z.number().int().positive()]))
        .parse(JSON.parse(e.API_RATE_LIMITS))
    : {};
  const rateLimits: Record<string, RateLimit> = {};
  for (const [group, spec] of Object.entries(raw)) rateLimits[group] = parseRateLimit(spec);
  return {
    rateLimits,
    mirror:
      e.API_MIRROR_BURST === undefined
        ? { rps: e.API_MIRROR_RPS }
        : { rps: e.API_MIRROR_RPS, burst: e.API_MIRROR_BURST },
    checkCacheTtlMs: e.API_CHECK_CACHE_TTL_MS,
    trustProxy: trustProxy(e.API_TRUST_PROXY),
    ...(e.API_REQUEST_TIMEOUT_MS === undefined ? {} : { requestTimeoutMs: e.API_REQUEST_TIMEOUT_MS }),
    ...(e.API_HANDLER_TIMEOUT_MS === undefined ? {} : { handlerTimeoutMs: e.API_HANDLER_TIMEOUT_MS }),
  };
}
