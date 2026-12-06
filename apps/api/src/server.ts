import Fastify from "fastify";
import type { FastifyInstance, FastifyServerOptions } from "fastify";
import type { StakeNetwork } from "@restaker/core";
import { StakeMoveIntentSchema, stakeMoveParamsAt, stakeMoveProblems } from "@restaker/core";
import type { Mirror } from "@restaker/hedera";
import { fetchNetworkNodes, prepareStakeMove } from "@restaker/hedera";
import type { AuthRouteOptions } from "./auth/routes.ts";
import { registerAuthRoutes } from "./auth/routes.ts";
import { registerCheckerRoutes } from "./checker.ts";
import type { ProposalRouteOptions } from "./proposals/routes.ts";
import { registerProposalRoutes } from "./proposals/routes.ts";
import type { DashboardRouteOptions } from "./dashboard/routes.ts";
import { registerDashboardRoutes, sessionVerifier } from "./dashboard/routes.ts";
import type { SegmentStore } from "./segments/routes.ts";
import { registerSegmentRoutes } from "./segments/routes.ts";
import type { HardeningOptions, ServerLimits } from "./hardening/index.ts";
import { registerHardening, serverLimits } from "./hardening/index.ts";

export interface ApiOptions {
  network: StakeNetwork;
  mirror: Mirror;
  /** Mainnet mirror for the read-only checker and node-health routes; omitted means no such routes. */
  checkMirror?: Mirror;
  /** Wallet sign-in (Phase 3 B2); omitted means no /v1/auth routes. */
  auth?: Pick<AuthRouteOptions, "domain" | "sessionSecret" | "loadAccount" | "store">;
  /** Holder dashboard (Phase 3 D); needs `auth` for the session secret. Omitted: no /v1/me routes. */
  dashboard?: Pick<DashboardRouteOptions, "store">;
  /** Mainnet account segments from the latest crawl; omitted: no /v1/mainnet/segments route. */
  segments?: { store: SegmentStore };
  /** Move preparation for stored proposals (Phase 2 C1); omitted means no /v1/proposals routes. */
  proposals?: Pick<ProposalRouteOptions, "proposals" | "committedMoves" | "latestSnapshot">;
  /** Rate limits and security headers; on by default, `false` turns both off (tests only). */
  hardening?: HardeningOptions | false;
  /** Body size, timeouts and trustProxy for the Fastify server. */
  limits?: ServerLimits;
  /** How long the checker reuses an account's mirror record (default 30 s). */
  checkCacheTtlMs?: number;
  now?: () => Date;
  logger?: FastifyServerOptions["logger"];
}

export function buildServer(opts: ApiOptions): FastifyInstance {
  const now = opts.now ?? (() => new Date());
  const app = Fastify({ logger: opts.logger ?? false, ...serverLimits(opts.limits) });
  if (opts.hardening !== false) registerHardening(app, { now, ...opts.hardening });
  // An unexpected error is logged in full but answered without its message (it may hold SQL or paths).
  app.setErrorHandler((error, req, reply) => {
    const err = error as { statusCode?: unknown; code?: unknown; message?: unknown };
    const status = typeof err.statusCode === "number" && err.statusCode >= 400 ? err.statusCode : 500;
    if (status >= 500) {
      req.log.error({ err: error }, "unhandled error");
      return reply.code(status).send({ error: "internal_error" });
    }
    return reply.code(status).send({
      error: typeof err.code === "string" ? err.code : "bad_request",
      message: typeof err.message === "string" ? err.message : "bad request",
    });
  });

  app.get("/v1/health", async () => ({ ok: true, network: opts.network }));
  if (opts.checkMirror) {
    registerCheckerRoutes(app, {
      mirror: opts.checkMirror,
      now,
      ...(opts.checkCacheTtlMs === undefined ? {} : { accountTtlMs: opts.checkCacheTtlMs }),
    });
  }
  if (opts.auth) registerAuthRoutes(app, { ...opts.auth, network: opts.network, now });
  if (opts.dashboard && opts.auth) {
    registerDashboardRoutes(app, {
      store: opts.dashboard.store,
      verifySession: sessionVerifier(opts.auth.sessionSecret),
      now,
    });
  }
  if (opts.segments) registerSegmentRoutes(app, { store: opts.segments.store });
  if (opts.proposals) {
    registerProposalRoutes(app, { ...opts.proposals, network: opts.network, mirror: opts.mirror, now });
  }

  /**
   * Builds fresh, unsigned stake-move bytes at click time (build plan Section 3.1). Bytes are never
   * built in advance or stored: they expire 180 s after validStart.
   */
  app.post("/v1/moves/prepare", async (req, reply) => {
    void reply.header("cache-control", "no-store");
    const intent = StakeMoveIntentSchema.safeParse(req.body);
    if (!intent.success) {
      return reply.code(400).send({
        error: "invalid_request",
        issues: intent.error.issues.map((i) => `${i.path.join(".") || "(body)"}: ${i.message}`),
      });
    }
    const { holder, targetNodeId, network } = intent.data;
    if (network !== opts.network) {
      return reply
        .code(400)
        .send({ error: "wrong_network", message: `this API builds ${opts.network} moves` });
    }

    let nodes;
    try {
      nodes = await fetchNetworkNodes(opts.mirror);
    } catch (err) {
      req.log.error({ err }, "mirror node list unavailable");
      return reply.code(503).send({ error: "mirror_unavailable" });
    }
    const node = nodes.find((n) => n.node_id === targetNodeId);
    if (!node) {
      return reply.code(422).send({
        error: "unknown_node",
        message: `node ${targetNodeId} is not in the ${opts.network} mirror's node list`,
        nodeIds: nodes.map((n) => n.node_id),
      });
    }

    const at = now();
    // Submit through the target node itself: one node account ID, chosen deterministically.
    const params = stakeMoveParamsAt({ holder, targetNodeId, submitNodeAccountId: node.node_account_id }, at);
    const prepared = prepareStakeMove(opts.network, params);
    const problems = stakeMoveProblems(prepared, intent.data, at);
    if (problems.length > 0) {
      req.log.error({ problems }, "prepared move failed its own check");
      return reply.code(500).send({ error: "self_check_failed" });
    }
    return prepared;
  });

  return app;
}
