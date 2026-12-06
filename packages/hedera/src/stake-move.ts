import { AccountId, AccountUpdateTransaction, Hbar, Timestamp, TransactionId } from "@hiero-ledger/sdk";
import type { PreparedStakeMove, StakeMoveParams, StakeNetwork } from "@restaker/core";
import {
  bytesToBase64,
  PreparedStakeMoveSchema,
  StakeMoveParamsSchema,
  stakeMoveExpiresAt,
  stakeMoveTransactionId,
} from "@restaker/core";

/**
 * Unsigned stake-move bytes (build plan Section 3.1), built with SDK 2.90.1: a frozen
 * AccountUpdateTransaction whose body sets only accountId and stakedNodeId, the holder as payer, and
 * exactly one node account ID (hedera-wallet-connect signs only for nodeAccountIds[0]).
 * Returns the TransactionList bytes as base64. Objects never leave this package (Section 3.7).
 * Memo and valid duration come from the params: `restaker:move:v1` with 180 s for a direct move, or
 * `restaker:move:<proposalId>` with 120 s for a stored proposal (Phase 2 task C1).
 *
 * apps/web rebuilds these bytes from the same params with SDK 2.79.0 and refuses any difference, so
 * every setter here must have an exact counterpart there (apps/web/src/lib/stake-move-2790.ts).
 */
export function buildStakeMove(params: StakeMoveParams): string {
  const p = StakeMoveParamsSchema.parse(params);
  const holder = AccountId.fromString(p.holder);
  const tx = new AccountUpdateTransaction()
    .setTransactionId(
      TransactionId.withValidStart(holder, new Timestamp(p.validStart.seconds, p.validStart.nanos)),
    )
    .setNodeAccountIds([AccountId.fromString(p.submitNodeAccountId)])
    .setTransactionValidDuration(p.validDurationSeconds)
    .setMaxTransactionFee(Hbar.fromTinybars(p.maxFeeTinybar))
    .setTransactionMemo(p.memo)
    .setAccountId(holder)
    .setStakedNodeId(p.targetNodeId)
    .freeze();
  return bytesToBase64(tx.toBytes());
}

export function prepareStakeMove(network: StakeNetwork, params: StakeMoveParams): PreparedStakeMove {
  return PreparedStakeMoveSchema.parse({
    network,
    params,
    bytes: buildStakeMove(params),
    transactionId: stakeMoveTransactionId(params),
    expiresAt: stakeMoveExpiresAt(params),
  });
}
