import Fastify from "fastify";
import type { FastifyInstance, FastifyServerOptions } from "fastify";
import type { StakeNetwork } from "@restaker/core";
import { StakeMoveIntentSchema, stakeMoveParamsAt, stakeMoveProblems } from "@restaker/core";
import type { Mirror } from "@restaker/hedera";
import { fetchNetworkNodes, prepareStakeMove } from "@restaker/hedera";
import type { AuthRouteOptions } from "./auth/routes.ts";
import { registerAuthRoutes } from "./auth/routes.ts";
import { registerCheckerRoutes } from "./checker.ts";

export interface ApiOptions {
  network: StakeNetwork;
  mirror: Mirror;
  /** Mainnet mirror for the read-only checker and node-health routes; omitted means no such routes. */
  checkMirror?: Mirror;
  /** Wallet sign-in (Phase 3 B2); omitted means no /v1/auth routes. */
  auth?: Pick<AuthRouteOptions, "domain" | "sessionSecret" | "loadAccount" | "store">;
  now?: () => Date;
  logger?: FastifyServerOptions["logger"];
}

export function buildServer(opts: ApiOptions): FastifyInstance {
  const now = opts.now ?? (() => new Date());
  const app = Fastify({ logger: opts.logger ?? false, bodyLimit: 4_096 });

  app.get("/v1/health", async () => ({ ok: true, network: opts.network }));
  if (opts.checkMirror) registerCheckerRoutes(app, { mirror: opts.checkMirror, now });
  if (opts.auth) registerAuthRoutes(app, { ...opts.auth, network: opts.network, now });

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
