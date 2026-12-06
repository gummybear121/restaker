import { AccountId, AccountUpdateTransaction, Hbar, Timestamp, TransactionId } from "@hiero-ledger/sdk";
import { proto } from "@hiero-ledger/proto";
import type { PreparedStakeMove, StakeMoveExpectation, StakeMoveParams } from "@restaker/core";
import {
  bytesToBase64,
  PreparedStakeMoveSchema,
  StakeMoveParamsSchema,
  stakeMoveProblems,
} from "@restaker/core";

/**
 * V12 safety rule. The web app never trusts a decode of server-built bytes: SDK 2.79.0 (pinned here by
 * hedera-wallet-connect 2.1.3) predates HIP-1195 hooks, so it decodes a 2.90.1 AccountUpdate that also
 * creates or deletes hooks as an ordinary stake move. Instead the app rebuilds the move from the params
 * with SDK 2.79.0 and requires the server's bytes to be byte-identical to the rebuild.
 *
 * Every setter mirrors packages/hedera/src/stake-move.ts (SDK 2.90.1).
 */
export function buildStakeMove2790Raw(params: StakeMoveParams): Uint8Array {
  const p = StakeMoveParamsSchema.parse(params);
  const holder = AccountId.fromString(p.holder);
  return new AccountUpdateTransaction()
    .setTransactionId(
      TransactionId.withValidStart(holder, new Timestamp(p.validStart.seconds, p.validStart.nanos)),
    )
    .setNodeAccountIds([AccountId.fromString(p.submitNodeAccountId)])
    .setTransactionValidDuration(p.validDurationSeconds)
    .setMaxTransactionFee(Hbar.fromTinybars(p.maxFeeTinybar))
    .setTransactionMemo(p.memo)
    .setAccountId(holder)
    .setStakedNodeId(p.targetNodeId)
    .freeze()
    .toBytes();
}

type Message = Record<string, unknown> | null | undefined;

function isZero(v: unknown): boolean {
  if (v === 0 || v === false) return true;
  if (typeof v === "object" && v !== null && "isZero" in v && typeof v.isZero === "function") {
    return v.isZero() === true;
  }
  return false;
}

/** Deletes a decoded singular scalar that holds its proto3 default, so the encoder leaves it out. */
function omitDefault(m: Message, ...fields: string[]): void {
  if (!m) return;
  for (const f of fields) if (Object.hasOwn(m, f) && isZero(m[f])) Reflect.deleteProperty(m, f);
}

/**
 * The same transaction in proto3 canonical form, which is what SDK 2.90.1 (protobufjs 8) emits.
 * SDK 2.79.0 (protobufjs 7) also writes these default values: shardNum 0 and realmNum 0 in every
 * AccountID, TransactionID.scheduled false, and zero Timestamp/Duration parts (measured 2026-12-05,
 * docs/verification/V12.md). They decode identically; only the encoding differs.
 *
 * Only these fixed, non-oneof scalar paths are touched. Oneof members (stakedNodeId, accountNum) keep
 * their zero values, because there a zero is meaningful (staking to node 0).
 *
 * This runs on bytes this module built itself from params, never on server bytes.
 */
export function canonicalize(local: Uint8Array): Uint8Array {
  const list = proto.TransactionList.decode(local);
  if (list.transactionList.length !== 1) throw new Error("expected exactly one transaction");
  const tx = list.transactionList[0] as proto.Transaction;
  const signed = proto.SignedTransaction.decode(tx.signedTransactionBytes as Uint8Array);
  const body = proto.TransactionBody.decode(signed.bodyBytes as Uint8Array);
  const b = body as unknown as Record<string, Message>;
  const txId = b["transactionID"] as Record<string, Message> | undefined;

  omitDefault(txId?.["accountID"], "shardNum", "realmNum");
  omitDefault(txId?.["transactionValidStart"], "seconds", "nanos");
  omitDefault(txId as Message, "scheduled");
  omitDefault(b["nodeAccountID"], "shardNum", "realmNum");
  omitDefault(b["transactionValidDuration"], "seconds");
  omitDefault(
    (b["cryptoUpdateAccount"] as Record<string, Message> | undefined)?.["accountIDToUpdate"],
    "shardNum",
    "realmNum",
  );

  signed.bodyBytes = proto.TransactionBody.encode(body).finish();
  tx.signedTransactionBytes = proto.SignedTransaction.encode(signed).finish();
  return proto.TransactionList.encode(list).finish();
}

/** Base64 of the SDK 2.79.0 rebuild, in canonical form. The server's bytes must equal this exactly. */
export function rebuildStakeMove2790(params: StakeMoveParams): string {
  return bytesToBase64(canonicalize(buildStakeMove2790Raw(params)));
}

export type MoveVerification = { ok: true; move: PreparedStakeMove } | { ok: false; problems: string[] };

/**
 * The only gate before a move goes to a wallet. `intent.memo` is the memo the page expects: omit it for
 * a direct move (`restaker:move:v1`, 180 s); pass `restaker:move:<proposalId>` for a proposal's move
 * (120 s), so a move for another proposal is refused.
 */
export function verifyPreparedMove(
  prepared: unknown,
  intent: StakeMoveExpectation,
  now: Date,
): MoveVerification {
  const problems = stakeMoveProblems(prepared, intent, now);
  if (problems.length > 0) return { ok: false, problems };
  const move = PreparedStakeMoveSchema.parse(prepared);
  let rebuilt: string;
  try {
    rebuilt = rebuildStakeMove2790(move.params);
  } catch (e) {
    return { ok: false, problems: [`SDK 2.79.0 could not rebuild the move: ${String(e)}`] };
  }
  if (rebuilt !== move.bytes) {
    return { ok: false, problems: ["the server's bytes differ from the SDK 2.79.0 rebuild of its params"] };
  }
  return { ok: true, move };
}
