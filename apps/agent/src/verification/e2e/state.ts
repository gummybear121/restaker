/**
 * The state file of one testnet end-to-end run (build plan Phase 2 test plan: "propose → bytes → wallet
 * sign → reconcile → trigger → assess → pull → HCS, nightly"). It extends the V2/V7/V8 base state, so
 * every transaction is a TxStep recorded as "pending" with its transaction ID before it is sent, and a
 * re-run resolves it from the mirror instead of sending it again.
 *
 * Plain JSON: amounts are decimal strings. The file holds account IDs, public keys, transaction IDs,
 * unsigned move bytes and mirror bytes. It never holds a private key: the holder's key is re-derived
 * from the funder key and the run ID on every run (see holderKeyFor in run.ts).
 */
import { z } from "zod";
import { hbarToTinybar } from "@restaker/core";
import { BaseStateSchema, emptyBase } from "../testnet-staking/state.ts";

const tinybar = z.string().regex(/^-?\d+$/);
const entity = z.string().regex(/^\d+\.\d+\.\d+$/);

export const RUN_ID = /^[A-Za-z0-9_-]{1,32}$/;

/** The proposal row the harness made (the shape `proposals` stores and the reconciler reads). */
export const E2EProposalSchema = z.object({
  id: z.string(),
  pd: z.number().int(),
  accountId: entity,
  fromNode: z.number().int(),
  toNode: z.number().int(),
  /** proposals.expires_at: signing close (23:45 UTC) of pd. */
  expiresAt: z.string(),
  stake: tinybar,
  /** "allocator": wf-v1 proposed this move; "direct": wf-v1 proposed nothing on testnet data. */
  source: z.enum(["allocator", "direct"]),
  /** What wf-v1 said for the holder: "proposal" or its skip reason, or why it could not run. */
  allocator: z.string(),
  /** Restaker's room rule for the target (informational on testnet, where every node is over max). */
  room: z.string(),
  /** sha256 over the /network/stake and /network/nodes texts the proposal was made from. */
  snapshotHash: z.string().regex(/^[0-9a-f]{64}$/),
});
export type E2EProposal = z.infer<typeof E2EProposalSchema>;

/** The prepared move as POST /v1/moves/prepare returns it (unsigned bytes, base64). */
export const PreparedMoveSchema = z.object({
  bytes: z.string(),
  transactionId: z.string(),
  expiresAt: z.string(),
  memo: z.string(),
  /** "proposal-id" when the builders accept `restaker:move:<id>`; "v1" for the generic memo. */
  memoKind: z.enum(["proposal-id", "v1"]),
});

export const ReconcileResultSchema = z.object({
  state: z.string(),
  path: z.string().optional(),
  tx: z.string().optional(),
  /** The move_executed message the reconciler queued (msg id and encoded payload). */
  ledger: z.object({ msgId: z.string(), payload: z.string() }).optional(),
  confirmedPd: z.number().int().optional(),
  passed: z.boolean(),
  detail: z.string(),
});

export const TriggerResultSchema = z.object({
  state: z.string(),
  rewardPaid: tinybar.optional(),
  chargedFee: tinybar.optional(),
  consensusTimestamp: z.string().optional(),
  passed: z.boolean(),
  detail: z.string(),
});

export const AllowanceResultSchema = z.object({
  granted: tinybar,
  remaining: tinybar,
  since: z.string(),
});

export const AssessmentSchema = z.object({
  id: z.string(),
  pd: z.number().int(),
  at: z.string(),
  periodFrom: z.number().int(),
  periodTo: z.number().int(),
  extra: tinybar,
  forfeitNet: tinybar,
  basis: tinybar,
  fee: tinybar,
  feeBps: tinybar,
  rateOld: tinybar,
  rateNew: tinybar,
  stakeHbar: tinybar,
  basisHashes: z.array(z.string()),
  note: z.string(),
});
export type E2EAssessment = z.infer<typeof AssessmentSchema>;

export const PullResultSchema = z.object({
  state: z.string(),
  amount: tinybar.optional(),
  chargedFee: tinybar.optional(),
  consensusTimestamp: z.string().optional(),
  passed: z.boolean(),
  detail: z.string(),
});

export const LEDGER_TYPES = [
  "move_executed",
  "payout_trigger",
  "allowance",
  "fee_assessed",
  "fee_collected",
] as const;
export type LedgerType = (typeof LEDGER_TYPES)[number];

export const LedgerEntrySchema = z.object({
  msgId: z.string(),
  /** The exact line submitted (encodeLedgerMessage output). Fixed before the first send. */
  payload: z.string(),
  confirmation: z
    .object({
      state: z.string(),
      topicSeq: z.string().optional(),
      runningHash: z.string().optional(),
      consensusTimestamp: z.string().optional(),
      detail: z.string().optional(),
    })
    .optional(),
});

export const E2EStateSchema = BaseStateSchema.extend({
  test: z.literal("E2E"),
  runId: z.string().regex(RUN_ID),
  holderTinybar: z.string().regex(/^\d+$/),
  allowanceCapTinybar: z.string().regex(/^\d+$/),
  fromNode: z.number().int().nonnegative(),
  /** --topic: an existing topic to write to instead of creating one. */
  topicArg: entity.optional(),
  holder: entity.optional(),
  /** DER public key of the holder (the private key is never stored). */
  holderPublicKey: z.string().optional(),
  proposal: E2EProposalSchema.optional(),
  prepared: PreparedMoveSchema.optional(),
  reconcile: ReconcileResultSchema.optional(),
  trigger: TriggerResultSchema.optional(),
  allowance: AllowanceResultSchema.optional(),
  assessment: AssessmentSchema.optional(),
  pull: PullResultSchema.optional(),
  topic: entity.optional(),
  ledger: z.record(z.string(), LedgerEntrySchema),
  /** The first failed check. A failed run is final: nothing after it is sent, a re-run reports it. */
  failure: z.object({ step: z.string(), reason: z.string() }).optional(),
  /** Set when every step passed. */
  completedAt: z.string().optional(),
});
export type E2EState = z.infer<typeof E2EStateSchema>;

export interface E2EInit {
  runId: string;
  holderHbar: bigint;
  allowanceCapTinybar: bigint;
  fromNode: number;
  topic?: string;
}

export function initE2E(funder: string, now: Date, init: E2EInit): E2EState {
  return {
    ...emptyBase(funder, now),
    test: "E2E",
    runId: init.runId,
    holderTinybar: hbarToTinybar(init.holderHbar).toString(),
    allowanceCapTinybar: init.allowanceCapTinybar.toString(),
    fromNode: init.fromNode,
    ...(init.topic ? { topicArg: init.topic } : {}),
    ledger: {},
  };
}
