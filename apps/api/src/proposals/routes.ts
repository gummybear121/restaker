import type { FastifyInstance } from "fastify";
import type {
  Period,
  ProposalState,
  RatePerHbar,
  Snapshot,
  StakeMove,
  StakeMoveExpectation,
  StakeNetwork,
  Tinybar,
} from "@restaker/core";
import {
  moveRoomProblem,
  ProposalIdSchema,
  signingOpen,
  stakeMoveParamsAt,
  stakeMoveProblems,
  stakeMoveProposalMemo,
} from "@restaker/core";
import type { Mirror } from "@restaker/hedera";
import { fetchNetworkNodes, prepareStakeMove } from "@restaker/hedera";

/** One row of the proposals table (packages/db, phase-1/foundation), as drizzle selects it. */
export interface ProposalRecord {
  id: string;
  pd: Period;
  /** The holder: account to update and payer of the move. */
  accountId: string;
  /** Node the account was on when proposed; null if it was not node-staked. */
  fromNode: number | null;
  toNode: number;
  stake: Tinybar;
  rFrom: RatePerHbar;
  rTo: RatePerHbar;
  gainDay: Tinybar;
  forfeit: Tinybar;
  algo: string;
  snapshotSha: string;
  state: ProposalState;
  expiresAt: Date;
}

export interface ProposalSource {
  get(id: string): Promise<ProposalRecord | undefined>;
}

export interface ProposalRouteOptions {
  network: StakeNetwork;
  /**
   * The network's mirror. When given, the submit node's account ID comes from its live node list, as in
   * POST /v1/moves/prepare; otherwise from the latest snapshot.
   */
  mirror?: Mirror;
  proposals: ProposalSource;
  /**
   * Restaker's moves already committed for period `pd` (executed or signed). The route passes the
   * proposal being built as `excludeId`, which must be left out, so a re-request for a signed proposal
   * does not count its own stake against its own target. They count against the target's room on top
   * of the latest snapshot.
   */
  committedMoves: (pd: Period, excludeId?: string) => Promise<StakeMove[]>;
  latestSnapshot: () => Promise<Snapshot>;
  now: () => Date;
}

/** Proposal states a move can still be built for. */
const BUILDABLE: ReadonlySet<ProposalState> = new Set(["open", "signed"]);

/**
 * POST /v1/proposals/:id/tx (build plan Phase 2 task C1, C2, C4): fresh unsigned bytes for a stored
 * proposal, built at click time. Holder as payer, one node account ID (the target's), staking field
 * only, memo `restaker:move:<id>`, valid for 120 s. Refused after 23:45 UTC and when the target no
 * longer has room against the latest snapshot plus Restaker's committed moves.
 */
export function registerProposalRoutes(app: FastifyInstance, opts: ProposalRouteOptions): void {
  app.post<{ Params: { id: string } }>("/v1/proposals/:id/tx", async (req, reply) => {
    void reply.header("cache-control", "no-store");
    const id = ProposalIdSchema.safeParse(req.params.id);
    if (!id.success) {
      return reply.code(400).send({
        error: "invalid_request",
        issues: id.error.issues.map((i) => `id: ${i.message}`),
      });
    }

    let proposal: ProposalRecord | undefined;
    try {
      proposal = await opts.proposals.get(id.data);
    } catch (err) {
      req.log.error({ err }, "proposal store unavailable");
      return reply.code(503).send({ error: "state_unavailable" });
    }
    if (!proposal) return reply.code(404).send({ error: "not_found" });
    const at = opts.now();
    if (!BUILDABLE.has(proposal.state)) {
      return reply.code(409).send({
        error: "proposal_not_open",
        state: proposal.state,
        message: `proposal is ${proposal.state}`,
      });
    }
    if (proposal.expiresAt.getTime() <= at.getTime()) {
      return reply.code(409).send({
        error: "proposal_expired",
        message: `proposal expired at ${proposal.expiresAt.toISOString()}`,
      });
    }
    if (!signingOpen(at)) {
      return reply.code(409).send({
        error: "signing_closed",
        message: "signing closes at 23:45 UTC; a move landing after midnight forfeits another day",
      });
    }

    let snapshot: Snapshot;
    let committed: StakeMove[];
    try {
      [snapshot, committed] = await Promise.all([
        opts.latestSnapshot(),
        opts.committedMoves(proposal.pd, proposal.id),
      ]);
    } catch (err) {
      req.log.error({ err }, "snapshot or committed moves unavailable");
      return reply.code(503).send({ error: "state_unavailable" });
    }
    const noRoom = moveRoomProblem(snapshot, committed, proposal.toNode, proposal.stake);
    if (noRoom !== null) return reply.code(409).send({ error: "no_room", message: noRoom });

    let submitNodeAccountId = snapshot.nodes.find((n) => n.nodeId === proposal.toNode)?.accountId;
    if (opts.mirror) {
      try {
        const nodes = await fetchNetworkNodes(opts.mirror);
        submitNodeAccountId = nodes.find((n) => n.node_id === proposal.toNode)?.node_account_id;
      } catch (err) {
        req.log.error({ err }, "mirror node list unavailable");
        return reply.code(503).send({ error: "mirror_unavailable" });
      }
    }
    if (submitNodeAccountId === undefined) {
      return reply.code(422).send({
        error: "unknown_node",
        message: `node ${proposal.toNode} is not in the ${opts.network} node list`,
      });
    }

    const memo = stakeMoveProposalMemo(proposal.id);
    const expected: StakeMoveExpectation = {
      network: opts.network,
      holder: proposal.accountId,
      targetNodeId: proposal.toNode,
      memo,
    };
    let prepared;
    try {
      const params = stakeMoveParamsAt(
        { holder: proposal.accountId, targetNodeId: proposal.toNode, submitNodeAccountId, memo },
        at,
      );
      prepared = prepareStakeMove(opts.network, params);
    } catch (err) {
      req.log.error({ err, proposalId: proposal.id }, "could not build the proposal's move");
      return reply.code(500).send({ error: "build_failed" });
    }
    const problems = stakeMoveProblems(prepared, expected, at);
    if (problems.length > 0) {
      req.log.error({ problems }, "prepared move failed its own check");
      return reply.code(500).send({ error: "self_check_failed" });
    }
    return prepared;
  });
}
