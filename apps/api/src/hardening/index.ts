import type { FastifyInstance } from "fastify";
import type { RateLimiter, RateLimitOptions } from "./rate-limit.ts";
import { createRateLimiter } from "./rate-limit.ts";
import type { SecurityHeadersOptions } from "./headers.ts";
import { securityHeadersHook } from "./headers.ts";

export * from "./cache.ts";
export * from "./env.ts";
export * from "./headers.ts";
export * from "./rate-limit.ts";

/**
 * Public-API hardening (rate limits and security headers) for a Fastify instance.
 *
 * Wiring, in apps/api/src/server.ts (buildServer):
 *
 *   const app = Fastify({ logger: opts.logger ?? false, ...serverLimits(opts.limits) });
 *   registerHardening(app, { now, ...opts.hardening });   // before or after the routes: hooks are root-level
 *
 * Hooks are added to the root instance (not inside a plugin), so they cover every route, the 404
 * handler included. Pass `rateLimit: false` or `headers: false` to leave one out.
 *
 * The per-account cache (cache.ts) is not installed here; it wraps the checker's mirror read, in
 * registerCheckerRoutes (apps/api/src/checker.ts):
 *
 *   const accounts = cachedAccountFetch(async (id) => (await fetchAccount(opts.mirror, id)).account, {
 *     now: opts.now,
 *     ...(opts.accountTtlMs === undefined ? {} : { ttlMs: opts.accountTtlMs }),
 *     cacheError: everySourceSaid404,
 *   });
 *   ...
 *   [c, account] = await Promise.all([cache.get(), accounts(id)]);   // was: [c, { account }] = ... fetchAccount(opts.mirror, id)
 */
export interface HardeningOptions {
  rateLimit?: RateLimitOptions | false;
  headers?: SecurityHeadersOptions | false;
  /** Clock for the rate limiter, unless rateLimit.now is given. */
  now?: () => Date;
}

export interface Hardening {
  /** The installed limiter, undefined when rateLimit is false. */
  limiter: RateLimiter | undefined;
}

export function registerHardening(app: FastifyInstance, opts: HardeningOptions = {}): Hardening {
  let limiter: RateLimiter | undefined;
  if (opts.rateLimit !== false) {
    const rl = opts.rateLimit ?? {};
    const now = rl.now ?? opts.now;
    limiter = createRateLimiter(now === undefined ? rl : { ...rl, now });
    app.addHook("onRequest", limiter.hook);
  }
  if (opts.headers !== false) app.addHook("onSend", securityHeadersHook(opts.headers ?? {}));
  return { limiter };
}
