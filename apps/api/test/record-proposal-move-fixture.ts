/**
 * Records the proposal stake-move fixture (Phase 2 task C1): a move with memo `restaker:move:<id>`, valid
 * for 120 s, built with SDK 2.90.1 at a fixed time against the recorded real testnet node list. No
 * network: the node list is replayed from apps/api/test/fixtures/testnet-nodes.
 *
 *   pnpm --filter @restaker/api exec tsx test/record-proposal-move-fixture.ts
 *
 * Deterministic: re-running it writes the same file unless SDK 2.90.1's encoding changed. apps/web
 * rebuilds these bytes with SDK 2.79.0 and requires byte equality.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { StakeMoveParams } from "@restaker/core";
import { stakeMoveParamsAt, stakeMoveProblems, stakeMoveProposalMemo } from "@restaker/core";
import { buildStakeMove, fetchNetworkNodes, Mirror, prepareStakeMove } from "@restaker/hedera";
import { edgeCaseParams } from "./edge-cases.ts";
import { MOVE_FIXTURE } from "./fixture-paths.ts";
import { replayTestnetNodes } from "./replay-fetch.ts";

const PROPOSAL_MOVE_FIXTURE = join(dirname(MOVE_FIXTURE), "testnet-proposal-prepared.json");

const recordedAt = new Date("2026-12-06T12:00:00.250Z");
const proposalId = "pd20793-0_0_1234";
const memo = stakeMoveProposalMemo(proposalId);
const request = { network: "testnet" as const, holder: "0.0.1234", targetNodeId: 3, memo };

const mirror = new Mirror([{ name: "replay", baseUrl: "https://testnet.mirrornode.hedera.com" }], {
  fetch: replayTestnetNodes().fetch,
});
const node = (await fetchNetworkNodes(mirror)).find((n) => n.node_id === request.targetNodeId);
if (!node) throw new Error(`node ${request.targetNodeId} is not in the recorded testnet node list`);

const params = stakeMoveParamsAt(
  {
    holder: request.holder,
    targetNodeId: request.targetNodeId,
    submitNodeAccountId: node.node_account_id,
    memo,
  },
  recordedAt,
);
const prepared = prepareStakeMove("testnet", params);
const problems = stakeMoveProblems(prepared, request, recordedAt);
if (problems.length > 0) throw new Error(`prepared move failed its own check: ${problems.join("; ")}`);

const vectorParams: StakeMoveParams[] = [
  ...edgeCaseParams(params),
  { ...params, memo: stakeMoveProposalMemo("Z".repeat(64)) },
  { ...params, memo: stakeMoveProposalMemo("a") },
];

mkdirSync(dirname(PROPOSAL_MOVE_FIXTURE), { recursive: true });
const fixture = {
  description:
    "Phase 2 C1 proposal stake move. `prepared` is prepareStakeMove (SDK 2.90.1) at `recordedAt` for proposal `proposalId`: memo restaker:move:<id>, valid 120 s, submit node from the recorded testnet node list (apps/api/test/fixtures/testnet-nodes). `vectors` are edge-case params with their SDK 2.90.1 bytes. Recorded by apps/api/test/record-proposal-move-fixture.ts without network. The holder is an example ID; these bytes are expired and unsigned.",
  recordedAt: recordedAt.toISOString(),
  proposalId,
  request,
  prepared,
  vectors: vectorParams.map((p) => ({ params: p, bytes: buildStakeMove(p) })),
};
writeFileSync(PROPOSAL_MOVE_FIXTURE, `${JSON.stringify(fixture, null, 2)}\n`);
process.stdout.write(`recorded ${prepared.transactionId} → ${PROPOSAL_MOVE_FIXTURE}\n`);
