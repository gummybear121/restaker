import { z } from "zod";

/**
 * The holder-signed stake move (build plan Section 3.1): an AccountUpdateTransaction that sets only
 * accountId and stakedNodeId, paid by the holder, with exactly one node account ID.
 *
 * These are wire types. A move crosses package boundaries as JSON params plus base64 bytes, never as
 * an SDK object (Section 3.7). No SDK here: apps/api builds the bytes with SDK 2.90.1
 * (@restaker/hedera) and apps/web rebuilds them with SDK 2.79.0 and requires byte equality.
 */

/**
 * Transaction memo of a move the holder asks for directly (POST /v1/moves/prepare). The account memo is
 * never touched (Ledger shows "Stake to: Node N").
 */
export const STAKE_MOVE_MEMO = "restaker:move:v1";
/** Prefix of every move memo. A move for a stored proposal carries `restaker:move:<proposalId>` (task C1). */
export const STAKE_MOVE_MEMO_PREFIX = "restaker:move:";
/** Hedera's transaction memo limit, in UTF-8 bytes. Move memos are ASCII, so bytes = characters. */
export const STAKE_MOVE_MEMO_MAX_BYTES = 100;
/** The network's maximum transaction valid duration (HederaConfig.transactionMaxValidDuration). */
export const STAKE_MOVE_VALID_DURATION_SECONDS = 180;
/** Valid duration of a move for a stored proposal (Phase 2 task C1). */
export const STAKE_MOVE_PROPOSAL_VALID_DURATION_SECONDS = 120;
/** Hard cap on the holder's max transaction fee: 0.1 HBAR. A CryptoUpdate costs about $0.00022. */
export const STAKE_MOVE_MAX_FEE_TINYBAR = 10_000_000n;
/** validStart is set this far before the API's clock, so a slightly fast server clock is not rejected. */
export const STAKE_MOVE_BACKDATE_SECONDS = 10;
/** A checker refuses a validStart further than this ahead of its own clock (clock skew allowance). */
export const STAKE_MOVE_MAX_CLOCK_SKEW_SECONDS = 30;
/** A move with less time than this left before expiry is not sent to a wallet. */
export const STAKE_MOVE_MIN_REMAINING_SECONDS = 15;

export const StakeNetworkSchema = z.enum(["testnet", "mainnet"]);
export type StakeNetwork = z.infer<typeof StakeNetworkSchema>;

/** shard.realm.num in canonical form (no leading zeros), so the string form is unique. */
const entityId = z
  .string()
  .regex(/^(0|[1-9]\d{0,18})\.(0|[1-9]\d{0,18})\.([1-9]\d{0,18})$/, "not a canonical entity ID");
const nodeId = z.int().min(0).max(1_000_000);

/** What the holder asked for when they clicked "Move". */
export const StakeMoveIntentSchema = z.strictObject({
  network: StakeNetworkSchema,
  holder: entityId,
  targetNodeId: nodeId,
});
export type StakeMoveIntent = z.infer<typeof StakeMoveIntentSchema>;

/**
 * A proposal ID that can go in a move memo. `v` + digits is reserved for generic memo versions, so
 * `restaker:move:v1` is never a proposal's memo and `restaker:move:v2` is never accepted.
 */
export const ProposalIdSchema = z
  .string()
  .regex(/^[A-Za-z0-9_-]{1,64}$/, "not a proposal ID ([A-Za-z0-9_-], 1 to 64 characters)")
  .refine((id) => !/^v\d+$/.test(id), "v<digits> is reserved for memo versions");

/** The transaction memo of the move for proposal `proposalId`. Throws if the ID cannot go in a memo. */
export function stakeMoveProposalMemo(proposalId: string): string {
  return `${STAKE_MOVE_MEMO_PREFIX}${ProposalIdSchema.parse(proposalId)}`;
}

const MOVE_MEMO = /^restaker:move:(?:v1|(?!v\d+$)[A-Za-z0-9_-]{1,64})$/;

/** Valid duration that goes with a memo: 180 s for the generic memo, 120 s for a proposal's. */
export function stakeMoveValidDurationFor(memo: string): 120 | 180 {
  return memo === STAKE_MOVE_MEMO
    ? STAKE_MOVE_VALID_DURATION_SECONDS
    : STAKE_MOVE_PROPOSAL_VALID_DURATION_SECONDS;
}

/** What a client expects of a prepared move: the intent, plus the memo (the generic memo if omitted). */
export interface StakeMoveExpectation extends StakeMoveIntent {
  memo?: string;
}

/**
 * A move's params. Exactly two shapes pass: the generic memo with 180 s, and a proposal memo
 * `restaker:move:<id>` with 120 s.
 */
export const StakeMoveParamsSchema = z
  .strictObject({
    /** Account to update; also the payer (transaction ID account). */
    holder: entityId,
    targetNodeId: nodeId,
    /** The single node account ID the transaction is frozen for. */
    submitNodeAccountId: entityId,
    validStart: z.strictObject({
      seconds: z.int().positive(),
      nanos: z.int().min(0).max(999_999_999),
    }),
    validDurationSeconds: z.literal([
      STAKE_MOVE_VALID_DURATION_SECONDS,
      STAKE_MOVE_PROPOSAL_VALID_DURATION_SECONDS,
    ]),
    /** Integer tinybar as a decimal string (money never travels as a float). */
    maxFeeTinybar: z
      .string()
      .regex(/^[1-9]\d{0,18}$/, "not a positive integer")
      // zod runs this even when the regex failed, so it must not throw on non-digits.
      .refine(
        (v) => /^\d+$/.test(v) && BigInt(v) <= STAKE_MOVE_MAX_FEE_TINYBAR,
        `above the ${STAKE_MOVE_MAX_FEE_TINYBAR} tinybar cap`,
      ),
    memo: z
      .string()
      .max(STAKE_MOVE_MEMO_MAX_BYTES)
      .regex(MOVE_MEMO, "not a Restaker move memo (restaker:move:v1 or restaker:move:<proposalId>)"),
  })
  .refine((p) => p.validDurationSeconds === stakeMoveValidDurationFor(p.memo), {
    path: ["validDurationSeconds"],
    message: "valid duration must be 180 s with the generic memo and 120 s with a proposal memo",
  });
export type StakeMoveParams = z.infer<typeof StakeMoveParamsSchema>;

const base64 = z
  .string()
  .regex(/^(?:[A-Za-z0-9+/]{4})+(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/, "not base64");

/** POST /v1/moves/prepare response. `bytes` is a frozen, unsigned TransactionList. */
export const PreparedStakeMoveSchema = z.strictObject({
  network: StakeNetworkSchema,
  params: StakeMoveParamsSchema,
  bytes: base64,
  transactionId: z.string(),
  expiresAt: z.iso.datetime(),
});
export type PreparedStakeMove = z.infer<typeof PreparedStakeMoveSchema>;

/** The SDK's TransactionId.toString(): `account@seconds.nanos`, nanos zero-padded to 9 digits. */
export function stakeMoveTransactionId(params: Pick<StakeMoveParams, "holder" | "validStart">): string {
  const { seconds, nanos } = params.validStart;
  return `${params.holder}@${seconds}.${String(nanos).padStart(9, "0")}`;
}

/** validStart + validDuration, in milliseconds since the epoch (sub-millisecond nanos dropped). */
function expiresAtMs(params: Pick<StakeMoveParams, "validStart" | "validDurationSeconds">): number {
  const { seconds, nanos } = params.validStart;
  return (seconds + params.validDurationSeconds) * 1000 + Math.floor(nanos / 1_000_000);
}

export function stakeMoveExpiresAt(
  params: Pick<StakeMoveParams, "validStart" | "validDurationSeconds">,
): string {
  return new Date(expiresAtMs(params)).toISOString();
}

/**
 * Params for a move prepared at `now`. validStart is backdated by STAKE_MOVE_BACKDATE_SECONDS and keeps
 * the clock's milliseconds as nanos, so two prepares in the same second get different transaction IDs.
 * `memo` defaults to the generic memo; `validDurationSeconds` defaults to the one that goes with the memo.
 */
export function stakeMoveParamsAt(
  move: {
    holder: string;
    targetNodeId: number;
    submitNodeAccountId: string;
    memo?: string;
    validDurationSeconds?: number;
  },
  now: Date,
  maxFeeTinybar: bigint = STAKE_MOVE_MAX_FEE_TINYBAR,
): StakeMoveParams {
  const memo = move.memo ?? STAKE_MOVE_MEMO;
  const ms = now.getTime() - STAKE_MOVE_BACKDATE_SECONDS * 1000;
  return StakeMoveParamsSchema.parse({
    holder: move.holder,
    targetNodeId: move.targetNodeId,
    submitNodeAccountId: move.submitNodeAccountId,
    validStart: { seconds: Math.floor(ms / 1000), nanos: (ms % 1000) * 1_000_000 },
    validDurationSeconds: move.validDurationSeconds ?? stakeMoveValidDurationFor(memo),
    maxFeeTinybar: maxFeeTinybar.toString(),
    memo,
  });
}

/**
 * Everything a client can check about a prepared move without an SDK: shape, that it is the move the
 * holder asked for (including the expected memo: `expected.memo`, or the generic memo if omitted), fee
 * cap, transaction ID and expiry consistent with the params, and the time window at `now`. An empty
 * list means no problem found.
 *
 * This does NOT prove the bytes encode the params. The web app proves that separately by rebuilding the
 * bytes from the params with its own SDK and requiring byte equality.
 */
export function stakeMoveProblems(prepared: unknown, intent: StakeMoveExpectation, now: Date): string[] {
  const parsed = PreparedStakeMoveSchema.safeParse(prepared);
  if (!parsed.success) {
    return parsed.error.issues.map(
      (i) => `invalid prepared move at ${i.path.join(".") || "(root)"}: ${i.message}`,
    );
  }
  const p = parsed.data;
  const problems: string[] = [];
  if (p.network !== intent.network) problems.push(`network is ${p.network}, expected ${intent.network}`);
  if (p.params.holder !== intent.holder)
    problems.push(`holder is ${p.params.holder}, expected ${intent.holder}`);
  if (p.params.targetNodeId !== intent.targetNodeId) {
    problems.push(`target node is ${p.params.targetNodeId}, expected ${intent.targetNodeId}`);
  }
  const memo = intent.memo ?? STAKE_MOVE_MEMO;
  if (p.params.memo !== memo) problems.push(`memo is ${p.params.memo}, expected ${memo}`);
  const txId = stakeMoveTransactionId(p.params);
  if (p.transactionId !== txId) problems.push(`transactionId is ${p.transactionId}, params give ${txId}`);
  const expiresAt = stakeMoveExpiresAt(p.params);
  if (p.expiresAt !== expiresAt) problems.push(`expiresAt is ${p.expiresAt}, params give ${expiresAt}`);

  const nowMs = now.getTime();
  const startMs = p.params.validStart.seconds * 1000;
  if (startMs > nowMs + STAKE_MOVE_MAX_CLOCK_SKEW_SECONDS * 1000) {
    problems.push(`validStart is more than ${STAKE_MOVE_MAX_CLOCK_SKEW_SECONDS} s in the future`);
  }
  const remainingMs = expiresAtMs(p.params) - nowMs;
  if (remainingMs < STAKE_MOVE_MIN_REMAINING_SECONDS * 1000) {
    problems.push(
      remainingMs <= 0
        ? "expired"
        : `expires in under ${STAKE_MOVE_MIN_REMAINING_SECONDS} s; prepare it again`,
    );
  }
  return problems;
}
