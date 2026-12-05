import { z } from "zod";

/**
 * Schemas for the two mirror-node endpoints the snapshotter archives.
 * Input must come from parseMirrorJson, so integers are already bigint.
 * Unknown fields are stripped here; the raw bytes are archived separately.
 */

const tinybar = z.bigint();
const smallInt = z
  .bigint()
  .refine((v) => v >= BigInt(Number.MIN_SAFE_INTEGER) && v <= BigInt(Number.MAX_SAFE_INTEGER), "out of range")
  .transform((v) => Number(v));
const mirrorTimestamp = z.string().regex(/^\d+\.\d{9}$/);
const entityId = z.string().regex(/^\d+\.\d+\.\d+$/);

export const StakingPeriodSchema = z.object({
  from: mirrorTimestamp,
  to: mirrorTimestamp,
});

/** GET /api/v1/network/stake */
export const NetworkStakeSchema = z.object({
  max_stake_rewarded: tinybar,
  max_staking_reward_rate_per_hbar: tinybar,
  max_total_reward: tinybar,
  node_reward_fee_fraction: z.number(),
  reserved_staking_rewards: tinybar,
  reward_balance_threshold: tinybar,
  stake_total: tinybar,
  staking_period: StakingPeriodSchema,
  staking_period_duration: smallInt,
  staking_periods_stored: smallInt,
  staking_reward_fee_fraction: z.number(),
  staking_reward_rate: tinybar,
  staking_start_threshold: tinybar,
  unreserved_staking_reward_balance: tinybar,
});
export type NetworkStake = z.infer<typeof NetworkStakeSchema>;

/** One element of GET /api/v1/network/nodes → nodes[] */
export const NetworkNodeSchema = z.object({
  node_id: smallInt,
  node_account_id: entityId,
  description: z.string().nullable(),
  decline_reward: z.boolean().optional(),
  max_stake: tinybar,
  min_stake: tinybar,
  stake: tinybar,
  stake_not_rewarded: tinybar,
  stake_rewarded: tinybar,
  reward_rate_start: tinybar,
  staking_period: StakingPeriodSchema.nullable(),
});
export type NetworkNode = z.infer<typeof NetworkNodeSchema>;

/** GET /api/v1/accounts/{id}?transactions=false */
export const AccountSchema = z.object({
  account: entityId,
  balance: z.object({ balance: tinybar, timestamp: mirrorTimestamp }),
  deleted: z.boolean(),
  decline_reward: z.boolean(),
  /** Phantom on removed nodes: the network forfeits it (build plan Section 2.1). */
  pending_reward: tinybar,
  staked_node_id: smallInt.nullable(),
  staked_account_id: entityId.nullable(),
  stake_period_start: mirrorTimestamp.nullable(),
});
export type Account = z.infer<typeof AccountSchema>;

/** GET /api/v1/network/nodes (one page) */
export const NetworkNodesPageSchema = z.object({
  nodes: z.array(NetworkNodeSchema),
  links: z.object({ next: z.string().nullable() }),
});
export type NetworkNodesPage = z.infer<typeof NetworkNodesPageSchema>;
