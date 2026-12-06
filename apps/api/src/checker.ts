import type { FastifyInstance } from "fastify";
import { checkAccount, nodeHealth, periodDate, periodOf, toWire } from "@restaker/core";
import type { Mirror, RawSnapshot } from "@restaker/hedera";
import { AllSourcesFailedError, fetchAccount, fetchSnapshot, MirrorHttpError } from "@restaker/hedera";
import { cachedAccountFetch } from "./hardening/cache.ts";

/**
 * The free, read-only mainnet checker and node-health data (build plan Phase 1 task E6, Phase 3 tasks
 * A1 and A2). Always mainnet, whatever network the API builds moves for: it reads public data only.
 * Every number is engine output (packages/core) for one snapshot; the API only caches and serialises.
 */
export interface CheckerOptions {
  mirror: Mirror;
  now: () => Date;
  /** How long a fetched snapshot is reused. The snapshot changes once a day; default 5 minutes. */
  snapshotTtlMs?: number;
  /** How long a checked account's mirror record is reused; default 30 s (hardening/cache.ts). */
  accountTtlMs?: number;
}

interface Cached {
  raw: RawSnapshot;
  fetchedAt: Date;
}

/** Shares one in-flight fetch; on a failed refresh keeps serving the last good snapshot. */
export class SnapshotCache {
  private cached: Cached | undefined;
  private inflight: Promise<Cached> | undefined;
  private readonly mirror: Mirror;
  private readonly now: () => Date;
  private readonly ttlMs: number;

  constructor(mirror: Mirror, now: () => Date, ttlMs: number) {
    this.mirror = mirror;
    this.now = now;
    this.ttlMs = ttlMs;
  }

  async get(): Promise<Cached> {
    const c = this.cached;
    if (c && this.now().getTime() - c.fetchedAt.getTime() < this.ttlMs) return c;
    this.inflight ??= fetchSnapshot(this.mirror)
      .then((raw) => (this.cached = { raw, fetchedAt: this.now() }))
      .finally(() => (this.inflight = undefined));
    try {
      return await this.inflight;
    } catch (err) {
      if (c) return c;
      throw err;
    }
  }
}

function snapshotMeta(c: Cached, now: Date) {
  const period = c.raw.snapshot.period;
  return {
    network: "mainnet" as const,
    period,
    date: periodDate(period),
    sha256: c.raw.sha256,
    fetchedAt: c.fetchedAt.toISOString(),
    /** False when the mirror has not yet published today's period (shortly after 00:00 UTC). */
    current: period === periodOf(now.getTime() / 1000),
  };
}

const ACCOUNT_ID = /^0\.0\.[1-9]\d{0,18}$/;

function everySourceSaid404(err: unknown): boolean {
  return (
    err instanceof AllSourcesFailedError &&
    err.errors.length > 0 &&
    err.errors.every((e) => e.error instanceof MirrorHttpError && e.error.status === 404)
  );
}

export function registerCheckerRoutes(app: FastifyInstance, opts: CheckerOptions): void {
  const cache = new SnapshotCache(opts.mirror, opts.now, opts.snapshotTtlMs ?? 5 * 60_000);
  // Repeat checks of one account within the TTL share one mirror call; a 404 is remembered briefly too.
  const accounts = cachedAccountFetch(async (id: string) => (await fetchAccount(opts.mirror, id)).account, {
    now: opts.now,
    ...(opts.accountTtlMs === undefined ? {} : { ttlMs: opts.accountTtlMs }),
    cacheError: everySourceSaid404,
  });

  app.get("/v1/mainnet/nodes", async (req, reply) => {
    let c: Cached;
    try {
      c = await cache.get();
    } catch (err) {
      req.log.error({ err }, "mainnet snapshot unavailable");
      return reply.code(503).send({ error: "mirror_unavailable" });
    }
    void reply.header("cache-control", "public, max-age=60");
    return { snapshot: snapshotMeta(c, opts.now()), ...toWire(nodeHealth(c.raw.snapshot)) };
  });

  app.get<{ Params: { id: string } }>("/v1/mainnet/accounts/:id/check", async (req, reply) => {
    const id = req.params.id;
    if (!ACCOUNT_ID.test(id)) {
      return reply
        .code(400)
        .send({ error: "invalid_account_id", message: "use the 0.0.x form, e.g. 0.0.1234" });
    }
    let c: Cached;
    let account;
    try {
      [c, account] = await Promise.all([cache.get(), accounts(id)]);
    } catch (err) {
      if (everySourceSaid404(err)) {
        return reply
          .code(404)
          .send({ error: "account_not_found", message: `${id} is not a mainnet account` });
      }
      req.log.error({ err }, "check failed");
      return reply.code(503).send({ error: "mirror_unavailable" });
    }
    void reply.header("cache-control", "private, max-age=30");
    return { snapshot: snapshotMeta(c, opts.now()), result: toWire(checkAccount(account, c.raw.snapshot)) };
  });
}
