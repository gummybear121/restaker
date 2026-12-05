/**
 * Records the V12 stake-move fixture from the real API route and the live public testnet mirror.
 *
 *   pnpm --filter @restaker/api record:move-fixture [holder=0.0.1234] [targetNodeId=3]
 *
 * Writes the mirror responses the route actually fetched (replayed by server.test.ts) and the move
 * fixture. Re-record only on purpose: a changed fixture means the bytes the web app must accept changed.
 */
import { createHash } from "node:crypto";
import { mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { PreparedStakeMoveSchema, StakeMoveIntentSchema } from "@restaker/core";
import { buildStakeMove, Mirror, PUBLIC_TESTNET_MIRROR } from "@restaker/hedera";
import { buildHookedStakeMove } from "../../../packages/hedera/test/hostile-stake-move.ts";
import { edgeCaseParams } from "./edge-cases.ts";
import { buildServer } from "../src/server.ts";
import { MOVE_FIXTURE, TESTNET_NODES_DIR } from "./fixture-paths.ts";

const request = StakeMoveIntentSchema.parse({
  network: "testnet",
  holder: process.argv[2] ?? "0.0.1234",
  targetNodeId: Number(process.argv[3] ?? "3"),
});

const fetched: { url: string; fetchedAt: string; text: string }[] = [];
const recordingFetch: typeof fetch = async (input, init) => {
  const res = await fetch(input, init);
  const text = await res.clone().text();
  if (res.ok) fetched.push({ url: String(input), fetchedAt: new Date().toISOString(), text });
  return res;
};

const recordedAt = new Date();
const app = buildServer({
  network: "testnet",
  mirror: new Mirror([PUBLIC_TESTNET_MIRROR], { fetch: recordingFetch }),
  now: () => recordedAt,
});
const res = await app.inject({ method: "POST", url: "/v1/moves/prepare", payload: request });
if (res.statusCode !== 200) throw new Error(`prepare answered ${res.statusCode}: ${res.body}`);
const prepared = PreparedStakeMoveSchema.parse(res.json());

mkdirSync(TESTNET_NODES_DIR, { recursive: true });
for (const f of readdirSync(TESTNET_NODES_DIR)) rmSync(join(TESTNET_NODES_DIR, f));
const files = fetched.map((f, i) => {
  const file = `network-nodes-${i + 1}.json`;
  writeFileSync(join(TESTNET_NODES_DIR, file), f.text);
  return {
    file,
    url: f.url,
    fetchedAt: f.fetchedAt,
    sha256: createHash("sha256").update(f.text).digest("hex"),
  };
});
writeFileSync(
  join(TESTNET_NODES_DIR, "manifest.json"),
  `${JSON.stringify({ source: PUBLIC_TESTNET_MIRROR.name, files }, null, 2)}\n`,
);

mkdirSync(dirname(MOVE_FIXTURE), { recursive: true });
const fixture = {
  description:
    "V12 stake move. `prepared` is the POST /v1/moves/prepare response (SDK 2.90.1) at `recordedAt` against the recorded testnet node list. `hostileBytes` is the same move plus one hook creation (SDK 2.90.1), which SDK 2.79.0 cannot see. `vectors` are edge-case params with their SDK 2.90.1 bytes. The holder is an example ID; these bytes are expired and unsigned.",
  recordedAt: recordedAt.toISOString(),
  request,
  prepared,
  hostileBytes: buildHookedStakeMove(prepared.params),
  vectors: edgeCaseParams(prepared.params).map((params) => ({ params, bytes: buildStakeMove(params) })),
};
writeFileSync(MOVE_FIXTURE, `${JSON.stringify(fixture, null, 2)}\n`);
process.stdout.write(`recorded ${prepared.transactionId} → ${MOVE_FIXTURE}\n`);
