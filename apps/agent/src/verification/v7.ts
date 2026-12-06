/**
 * Gating test V7 on TESTNET: can a third party trigger a staking payout with a 0-value transfer?
 * Stages, state file and timing: testnet-staking/v7-stages.ts. Run from the workspace root:
 *   tsx apps/agent/src/verification/v7.ts setup    --execute --out <evidence.json>   day c
 *   tsx apps/agent/src/verification/v7.ts trigger  --execute --out <evidence.json>   day c+2 from 00:05 UTC
 *   tsx apps/agent/src/verification/v7.ts evaluate --out <evidence.json>             any time after trigger
 * Env: TESTNET_FUNDER_ID, TESTNET_FUNDER_KEY (DER, testnet only; needed with --execute).
 * Without --execute every stage is a dry run. Exit codes: see testnet-staking/cli.ts.
 */
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { realCliDeps, runStageCli, type CliDeps } from "./testnet-staking/cli.ts";
import { V7_SPEC } from "./testnet-staking/v7-stages.ts";

export function main(argv: string[], deps: CliDeps = realCliDeps()): Promise<number> {
  return runStageCli(argv, V7_SPEC, deps);
}

const entry = process.argv[1];
if (entry !== undefined && import.meta.url === pathToFileURL(resolve(entry)).href) {
  process.exitCode = await main(process.argv.slice(2));
}
