import {
  AccountId,
  AccountUpdateTransaction,
  ContractId,
  EvmHook,
  Hbar,
  HookCreationDetails,
  HookExtensionPoint,
  Timestamp,
  TransactionId,
} from "@hiero-ledger/sdk";
import type { StakeMoveParams } from "@restaker/core";
import { bytesToBase64 } from "@restaker/core";

/**
 * TEST ONLY. The same move as buildStakeMove plus one HIP-1195 hook creation, built with SDK 2.90.1.
 * SDK 2.79.0 has no hooks fields, so it decodes these bytes as an ordinary stake move. The web app must
 * reject them anyway; the committed fixture carries these bytes so its test can prove that.
 */
export function buildHookedStakeMove(p: StakeMoveParams): string {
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
    .addHookToCreate(
      new HookCreationDetails({
        extensionPoint: HookExtensionPoint.ACCOUNT_ALLOWANCE_HOOK,
        hookId: 1,
        evmHook: new EvmHook({ contractId: ContractId.fromString("0.0.999") }),
      }),
    )
    .freeze();
  return bytesToBase64(tx.toBytes());
}
