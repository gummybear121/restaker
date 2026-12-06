import { isIPv6 } from "node:net";
import type { FastifyReply, FastifyRequest } from "fastify";

/**
 * Token-bucket rate limiting for the public API, with no dependency beyond Fastify.
 *
 * Two layers, both checked in one onRequest hook before any handler runs:
 * - per client and route group: each group (check, auth, moves, ...) has its own bucket per client key,
 *   so a burst of checks does not use up the sign-in budget;
 * - one GLOBAL bucket for the routes that call a mirror on every request, so the API as a whole stays
 *   under a mirror budget whatever the number of clients (build plan V13: the public mirror is
 *   budgeted at <= 40 RPS; the default here is half of that, 20 RPS).
 *
 * A request is admitted only if every bucket it needs has a token; tokens are then taken from all of
 * them. A refused request takes no token, so a client over its own limit cannot drain the global bucket.
 *
 * Client key: `req.ip`. Behind a reverse proxy or load balancer `req.ip` is the proxy's address, so
 * every client would share one bucket, unless Fastify's `trustProxy` server option is set. Set it to
 * the proxy's addresses or CIDRs (Fastify 5.12.8 ignores a hop count); trusting X-Forwarded-For from
 * the open internet would let a client pick its own key. IPv6 clients are keyed by their /64 prefix,
 * since one host usually controls a whole /64 (see clientKey).
 *
 * Memory: buckets live in insertion-ordered Maps used as LRU lists. A bucket idle long enough to be
 * full again is the same as no bucket, so it is dropped (amortised O(1) per request, no timers), and
 * each group holds at most `maxBucketsPerGroup` buckets; past that the least recently used is evicted.
 */

/** `limit` requests per `windowMs`, as a bucket of capacity `limit` refilled at `limit / windowMs`. */
export interface RateLimit {
  limit: number;
  windowMs: number;
}

/** A route as the limiter sees it: the method and Fastify's route pattern, e.g. "/v1/mainnet/accounts/:id/check". */
export interface RouteRef {
  method: string;
  url: string;
}

export interface RouteGroup {
  name: string;
  match: (route: RouteRef) => boolean;
  limit: RateLimit;
}

export interface MirrorBudget {
  /** Sustained mirror-calling requests per second across all clients. Default 20 (half the 40 RPS budget). */
  rps: number;
  /** Bucket capacity: how many may arrive at once after a quiet spell. Default: one second's worth (rps). */
  burst?: number;
}

export interface RateLimitOptions {
  /** Route groups, first match wins. Default DEFAULT_ROUTE_GROUPS. */
  groups?: RouteGroup[];
  /** Overrides the limit of groups by name (e.g. from API_RATE_LIMITS); "default" is the fallback group. */
  limits?: Record<string, RateLimit>;
  /** Per-client limit for routes in no group, unknown URLs (404) included. `false`: no limit. Default 120/min. */
  fallback?: RateLimit | false;
  /** Routes that call a mirror on every request and so take a token from the global bucket. */
  mirrorRoutes?: (route: RouteRef) => boolean;
  /** Global mirror budget. `false`: no global bucket. Default { rps: 20 }. */
  mirror?: MirrorBudget | false;
  /** Bound on buckets kept per group. Default 10,000. */
  maxBucketsPerGroup?: number;
  /** The client key. Default clientKey(req.ip). */
  keyFor?: (req: FastifyRequest) => string;
  now?: () => Date;
}

export const perMinute = (limit: number): RateLimit => ({ limit, windowMs: 60_000 });

export const CHECK_ROUTE = "/v1/mainnet/accounts/:id/check";

/** check 30/min, other mainnet reads 60/min, auth 10/min, moves and proposals 20/min, me 30/min, per client. */
export const DEFAULT_ROUTE_GROUPS: readonly RouteGroup[] = [
  { name: "check", match: (r) => r.url === CHECK_ROUTE, limit: perMinute(30) },
  { name: "mainnet", match: (r) => r.url.startsWith("/v1/mainnet/"), limit: perMinute(60) },
  { name: "auth", match: (r) => r.url.startsWith("/v1/auth/"), limit: perMinute(10) },
  {
    name: "moves",
    match: (r) => r.url.startsWith("/v1/moves/") || r.url.startsWith("/v1/proposals"),
    limit: perMinute(20),
  },
  { name: "me", match: (r) => r.url.startsWith("/v1/me/"), limit: perMinute(30) },
];

export const DEFAULT_FALLBACK: RateLimit = perMinute(120);

/**
 * Routes that read a mirror on every request: the checker (account lookup), stake-move preparation
 * (node list) and sign-in verification (account key). The node-health route and the checker's
 * snapshot are served from SnapshotCache, so they are not charged.
 */
export const defaultMirrorRoutes = (r: RouteRef): boolean =>
  r.url === CHECK_ROUTE ||
  r.url === "/v1/moves/prepare" ||
  r.url === "/v1/auth/verify" ||
  r.url.startsWith("/v1/proposals");

export const DEFAULT_MIRROR_RPS = 20;
const DEFAULT_MAX_BUCKETS = 10_000;
const UNMATCHED = "default";

function checkLimit(name: string, l: RateLimit): void {
  if (!Number.isInteger(l.limit) || l.limit < 1 || !(l.windowMs > 0) || !Number.isFinite(l.windowMs)) {
    throw new Error(`rate limit ${name}: limit must be an integer >= 1 and windowMs > 0`);
  }
}

interface Bucket {
  tokens: number;
  updatedAt: number;
}

/** Token buckets for one limit, keyed by client, bounded and LRU-ordered. */
export class BucketStore {
  private readonly buckets = new Map<string, Bucket>();
  private readonly capacity: number;
  private readonly perMs: number;
  /** After this long without a request a bucket is full again, i.e. the same as no bucket. */
  private readonly idleMs: number;
  private readonly maxBuckets: number;

  constructor(limit: RateLimit, maxBuckets: number) {
    this.capacity = limit.limit;
    this.perMs = limit.limit / limit.windowMs;
    this.idleMs = limit.windowMs;
    this.maxBuckets = maxBuckets;
  }

  get size(): number {
    return this.buckets.size;
  }

  /** Tokens `key` would have at time t; does not create a bucket. */
  tokens(key: string, t: number): number {
    const b = this.buckets.get(key);
    if (!b) return this.capacity;
    return Math.min(this.capacity, b.tokens + Math.max(0, t - b.updatedAt) * this.perMs);
  }

  /** Milliseconds until `key` has a whole token, 0 if it has one now. */
  waitMs(key: string, t: number): number {
    const have = this.tokens(key, t);
    return have >= 1 ? 0 : (1 - have) / this.perMs;
  }

  /** Takes one token (the caller checked there is one) and moves the bucket to the LRU tail. */
  take(key: string, t: number): void {
    const tokens = this.tokens(key, t) - 1;
    this.buckets.delete(key);
    this.buckets.set(key, { tokens, updatedAt: t });
    this.evict(t);
  }

  private evict(t: number): void {
    // Map order is last-use order, so idle buckets are at the head: stop at the first live one.
    for (const [key, b] of this.buckets) {
      if (t - b.updatedAt < this.idleMs) break;
      this.buckets.delete(key);
    }
    for (const key of this.buckets.keys()) {
      if (this.buckets.size <= this.maxBuckets) break;
      this.buckets.delete(key);
    }
  }
}

/**
 * The rate-limit key for an address: IPv4 as is, IPv4-mapped IPv6 as the IPv4 address, other IPv6
 * as its /64 prefix (one host or customer usually holds a whole /64, so a per-address key is free to
 * rotate). Anything else is returned unchanged.
 */
export function clientKey(ip: string): string {
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(ip);
  if (mapped?.[1]) return mapped[1];
  const addr = ip.split("%")[0] ?? ip;
  if (!isIPv6(addr)) return ip;
  const [head = "", tail] = addr.split("::");
  const h = head === "" ? [] : head.split(":");
  const tl = tail === undefined || tail === "" ? [] : tail.split(":");
  const fill = tail === undefined ? [] : Array<string>(Math.max(0, 8 - h.length - tl.length)).fill("0");
  const groups = [...h, ...fill, ...tl].slice(0, 4).map((g) => Number.parseInt(g, 16).toString(16));
  return `${groups.join(":")}::/64`;
}

export type Decision =
  | { ok: true; group: string }
  | { ok: false; group: string; scope: "client" | "mirror"; retryAfterSeconds: number };

export interface RateLimiter {
  /** Decides for one request and, if admitted, takes its tokens. */
  admit(key: string, route: RouteRef | undefined): Decision;
  /** The Fastify onRequest hook: 429 with retry-after when refused. */
  hook: (req: FastifyRequest, reply: FastifyReply) => Promise<FastifyReply | undefined>;
  /** Buckets held per group (and "mirror"), for tests and metrics. */
  bucketCounts(): Record<string, number>;
}

export function createRateLimiter(opts: RateLimitOptions = {}): RateLimiter {
  const now = opts.now ?? (() => new Date());
  const maxBuckets = opts.maxBucketsPerGroup ?? DEFAULT_MAX_BUCKETS;
  if (!Number.isInteger(maxBuckets) || maxBuckets < 1) throw new Error("maxBucketsPerGroup must be >= 1");
  const keyFor = opts.keyFor ?? ((req: FastifyRequest) => clientKey(req.ip));
  const isMirrorRoute = opts.mirrorRoutes ?? defaultMirrorRoutes;
  const groups = opts.groups ?? DEFAULT_ROUTE_GROUPS;
  const overrides = opts.limits ?? {};

  const known = new Set([...groups.map((g) => g.name), UNMATCHED]);
  for (const name of Object.keys(overrides)) {
    if (!known.has(name)) throw new Error(`rate limit for unknown route group "${name}"`);
  }

  const stores = new Map<string, BucketStore>();
  for (const g of groups) {
    const limit = overrides[g.name] ?? g.limit;
    checkLimit(g.name, limit);
    stores.set(g.name, new BucketStore(limit, maxBuckets));
  }
  const fallback = overrides[UNMATCHED] ?? opts.fallback ?? DEFAULT_FALLBACK;
  if (fallback) {
    checkLimit(UNMATCHED, fallback);
    stores.set(UNMATCHED, new BucketStore(fallback, maxBuckets));
  }

  const budget = opts.mirror === undefined ? { rps: DEFAULT_MIRROR_RPS } : opts.mirror;
  let mirror: BucketStore | undefined;
  if (budget) {
    if (!(budget.rps > 0) || !Number.isFinite(budget.rps)) throw new Error("mirror rps must be > 0");
    const burst = budget.burst ?? Math.max(1, Math.floor(budget.rps));
    checkLimit("mirror", { limit: burst, windowMs: 1 });
    mirror = new BucketStore({ limit: burst, windowMs: (burst / budget.rps) * 1_000 }, 1);
  }
  const GLOBAL = "global";

  const seconds = (ms: number) => Math.max(1, Math.ceil(ms / 1_000));

  function admit(key: string, route: RouteRef | undefined): Decision {
    const t = now().getTime();
    const group = (route && groups.find((g) => g.match(route))?.name) ?? UNMATCHED;
    const store = stores.get(group);
    const global = route && mirror && isMirrorRoute(route) ? mirror : undefined;

    const clientWait = store ? store.waitMs(key, t) : 0;
    if (clientWait > 0) return { ok: false, group, scope: "client", retryAfterSeconds: seconds(clientWait) };
    const mirrorWait = global ? global.waitMs(GLOBAL, t) : 0;
    if (mirrorWait > 0) return { ok: false, group, scope: "mirror", retryAfterSeconds: seconds(mirrorWait) };

    store?.take(key, t);
    global?.take(GLOBAL, t);
    return { ok: true, group };
  }

  // Async hook: returning the reply after send() ends the request here (Fastify hooks contract).
  async function hook(req: FastifyRequest, reply: FastifyReply): Promise<FastifyReply | undefined> {
    const url = req.routeOptions.url;
    const d = admit(keyFor(req), url === undefined ? undefined : { method: req.method, url });
    if (d.ok) return undefined;
    req.log.warn({ group: d.group, scope: d.scope }, "rate limited");
    return reply
      .code(429)
      .header("retry-after", String(d.retryAfterSeconds))
      .header("cache-control", "no-store")
      .send({
        error: "rate_limited",
        message:
          d.scope === "mirror"
            ? "the service is busy, try again shortly"
            : "too many requests, try again shortly",
        retryAfterSeconds: d.retryAfterSeconds,
      });
  }

  function bucketCounts(): Record<string, number> {
    const out: Record<string, number> = {};
    for (const [name, s] of stores) out[name] = s.size;
    if (mirror) out["mirror"] = mirror.size;
    return out;
  }

  return { admit, hook, bucketCounts };
}

/** The onRequest hook factory: `app.addHook("onRequest", rateLimitHook(opts))`. */
export function rateLimitHook(opts: RateLimitOptions = {}): RateLimiter["hook"] {
  return createRateLimiter(opts).hook;
}
