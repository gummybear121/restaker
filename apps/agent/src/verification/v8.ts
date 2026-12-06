/**
 * Gating test V8 on TESTNET: does the switch day pay on the old node?
 * Stages, state file and timing: testnet-staking/v8-stages.ts. Run from the workspace root:
 *   tsx apps/agent/src/verification/v8.ts setup    --execute --out <e.json>   day s
 *   tsx apps/agent/src/verification/v8.ts move     --execute --out <e.json>   day D = s+2, 11:00–13:00 UTC
 *   tsx apps/agent/src/verification/v8.ts trigger  --execute --out <e.json>   D+1, D+2, D+3, each after 00:05 UTC
 *   tsx apps/agent/src/verification/v8.ts evaluate --out <e.json>             after the third trigger
 * Env: TESTNET_FUNDER_ID, TESTNET_FUNDER_KEY (DER, testnet only; needed with --execute).
 * Without --execute every stage is a dry run. Exit codes: see testnet-staking/cli.ts.
 */
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { realCliDeps, runStageCli, type CliDeps } from "./testnet-staking/cli.ts";
import { V8_SPEC } from "./testnet-staking/v8-stages.ts";

export function main(argv: string[], deps: CliDeps = realCliDeps()): Promise<number> {
  return runStageCli(argv, V8_SPEC, deps);
}

const entry = process.argv[1];
if (entry !== undefined && import.meta.url === pathToFileURL(resolve(entry)).href) {
  process.exitCode = await main(process.argv.slice(2));
}
