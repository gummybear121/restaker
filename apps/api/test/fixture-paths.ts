import { join } from "node:path";

const ROOT = join(import.meta.dirname, "..", "..", "..");

/** Real testnet /network/nodes pages, as fetched by the route when the move fixture was recorded. */
export const TESTNET_NODES_DIR = join(ROOT, "apps", "api", "test", "fixtures", "testnet-nodes");

/**
 * The committed stake-move fixture: request, the API's PreparedStakeMove (params + SDK 2.90.1 bytes)
 * and hostile bytes. Checked for drift by apps/api and packages/hedera, rebuilt by apps/web with SDK 2.79.0.
 */
export const MOVE_FIXTURE = join(
  ROOT,
  "packages",
  "core",
  "test",
  "fixtures",
  "stake-move",
  "testnet-prepared.json",
);

/** Real mainnet snapshot and accounts of period 20792 (2026-12-05), archived by the agent. */
export const MAINNET_PD_20792_DIR = join(ROOT, "packages", "core", "test", "fixtures", "mainnet", "pd-20792");
