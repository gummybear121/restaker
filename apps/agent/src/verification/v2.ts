/**
 * Gating test V2, part (b), on TESTNET: charged_tx_fee of a CryptoUpdate signed under a 2-of-2 key
 * versus a 1-signature CryptoUpdate (does the ×9 network multiplier apply to signature extras?).
 * Stages and state: testnet-staking/v2-stages.ts. Run from the workspace root:
 *   tsx apps/agent/src/verification/v2.ts run --execute --out <evidence.json>   any time, a few minutes
 *   tsx apps/agent/src/verification/v2.ts evaluate --out <evidence.json>        re-read (read-only)
 * Env: TESTNET_FUNDER_ID, TESTNET_FUNDER_KEY (DER, testnet only; needed with --execute).
 * The wallet half of V2 (agent as payer, holder signs via WalletConnect) is not covered here.
 */
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { realCliDeps, runStageCli, type CliDeps } from "./testnet-staking/cli.ts";
import { V2_SPEC } from "./testnet-staking/v2-stages.ts";

export function main(argv: string[], deps: CliDeps = realCliDeps()): Promise<number> {
  return runStageCli(argv, V2_SPEC, deps);
}

const entry = process.argv[1];
if (entry !== undefined && import.meta.url === pathToFileURL(resolve(entry)).href) {
  process.exitCode = await main(process.argv.slice(2));
}
