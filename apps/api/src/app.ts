import { parseMirrorJson } from "@restaker/core";
import { createDb, dbProposalSource } from "@restaker/db";
import { fetchAccount, Mirror } from "@restaker/hedera";
import { SnapshotCache } from "./checker.ts";
import { createDbDashboardStore } from "./dashboard/db-store.ts";
import { emptyDashboardStore } from "./dashboard/empty-store.ts";
import { createDbSegmentStore } from "./segments/db-store.ts";
import { firstStoreWithScan } from "./segments/fallback-store.ts";
import { createPublishedSegmentStore } from "./segments/published-store.ts";
import type { ApiConfig } from "./config.ts";
import { buildServer } from "./server.ts";

/**
 * The API as configured by the environment, not yet listening: main.ts listens on a port, vercel.ts
 * hands it requests from a serverless function.
 */
export function createApi(config: ApiConfig) {
  const mirror = new Mirror(config.mirrorSources);
  const now = () => new Date();
  const conn = config.databaseUrl ? createDb(config.databaseUrl) : undefined;
  // Room for a proposal is re-checked against the network the move is built for.
  const moveSnapshots = new SnapshotCache(mirror, now, 5 * 60_000);
  const app = buildServer({
    network: config.network,
    mirror,
    checkMirror: new Mirror(config.checkMirrorSources),
    ...(config.auth
      ? {
          auth: {
            ...config.auth,
            // The raw record, `key` included (the core AccountSchema strips it).
            loadAccount: async (id: string) => parseMirrorJson((await fetchAccount(mirror, id)).file.text),
          },
        }
      : {}),
    hardening: { rateLimit: { limits: config.hardening.rateLimits, mirror: config.hardening.mirror } },
    limits: {
      trustProxy: config.hardening.trustProxy,
      ...(config.hardening.requestTimeoutMs === undefined
        ? {}
        : { requestTimeoutMs: config.hardening.requestTimeoutMs }),
      ...(config.hardening.handlerTimeoutMs === undefined
        ? {}
        : { handlerTimeoutMs: config.hardening.handlerTimeoutMs }),
    },
    checkCacheTtlMs: config.hardening.checkCacheTtlMs,
    // Without a database no account is a client: the dashboard says so instead of a missing route.
    dashboard: { store: conn ? createDbDashboardStore(conn.db) : emptyDashboardStore },
    // Without a database, the last published crawl (dated by its scannedAt).
    segments: {
      store: conn
        ? firstStoreWithScan(createDbSegmentStore(conn.db), createPublishedSegmentStore())
        : createPublishedSegmentStore(),
    },
    ...(conn
      ? {
          proposals: {
            proposals: dbProposalSource(conn.db),
            committedMoves: dbProposalSource(conn.db).committedMoves,
            latestSnapshot: async () => (await moveSnapshots.get()).raw.snapshot,
          },
        }
      : {}),
    logger: { level: config.logLevel },
  });
  app.addHook("onClose", async () => conn?.close());
  return app;
}
