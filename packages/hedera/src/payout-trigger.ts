import {
  AccountId,
  Hbar,
  PublicKey,
  Timestamp,
  Transaction,
  TransactionId,
  TransferTransaction,
} from "@hiero-ledger/sdk";
import { parseMirrorJson } from "@restaker/core";
import { z } from "zod";
import { isNotFound, transactionPath } from "./ledger-confirm.ts";
import type { Mirror } from "./mirror/failover.ts";
import { mirrorTransactionId, type LedgerSigner } from "./tx/ledger-message.ts";

/**
 * Payout trigger (build plan Phase 2 task E, gating test V7). Hedera pays a pending staking reward
 * only when the staked account's balance or stake settings change, so the agent sends a CryptoTransfer
 * that names the client account X. The agent is payer and only signer: X never signs. Methods, as V7
 * tests them:
 *   zero-value-pair    [{X,0},{agent,0}]   (V7 as written)
 *   zero-value-single  [{X,0}]             (V7 repeat)
 *   one-tinybar        [{agent,−1},{X,+1}] (the fallback CompIt uses; inbound transfers are seen to
 *                                           trigger payouts on mainnet)
 * Until V7 decides, the default is one-tinybar. Signing goes through `LedgerSigner` (KMS in production).
 */
export const PAYOUT_TRIGGER_METHODS = ["zero-value-pair", "zero-value-single", "one-tinybar"] as const;
export type PayoutTriggerMethod = (typeof PAYOUT_TRIGGER_METHODS)[number];
export const DEFAULT_PAYOUT_TRIGGER_METHOD: PayoutTriggerMethod = "one-tinybar";
export const PAYOUT_TRIGGER_MEMO = "restaker:payout:v1";
/** 0.02 HBAR: about 10x a real mainnet CryptoTransfer (224,131 tinybar charged on 2026-12-05). */
export const PAYOUT_TRIGGER_MAX_FEE_TINYBAR = 2_000_000n;
export const PAYOUT_TRIGGER_VALID_DURATION_S = 120;

const ENTITY = /^0\.0\.\d+$/;

function entity(id: string, what: string): string {
  if (!ENTITY.test(id)) throw new Error(`${what} must be a 0.0.x ID: ${id}`);
  return id;
}

export interface HbarTransfer {
  account: string;
  /** Tinybar; negative is a debit. */
  amount: bigint;
}

/** The transfer list a method sends for target `account` paid by `payer`. */
export function payoutTriggerTransfers(
  method: PayoutTriggerMethod,
  account: string,
  payer: string,
): HbarTransfer[] {
  entity(account, "target account");
  entity(payer, "payer");
  if (account === payer) throw new Error(`the agent cannot trigger its own payout: ${account}`);
  switch (method) {
    case "zero-value-pair":
      return [
        { account, amount: 0n },
        { account: payer, amount: 0n },
      ];
    case "zero-value-single":
      return [{ account, amount: 0n }];
    case "one-tinybar":
      return [
        { account: payer, amount: -1n },
        { account, amount: 1n },
      ];
  }
}

export interface PayoutTriggerSpec {
  /** The client account X whose pending reward is to be paid. */
  account: string;
  /** The agent account: pays the fee and is the only signer. */
  payer: string;
  submitNodeAccountId: string;
  validStart: Date;
  method?: PayoutTriggerMethod;
  validDurationSeconds?: number;
  maxFeeTinybar?: bigint;
}

export interface SignedPayoutTrigger {
  bytes: Uint8Array;
  /** Mirror-node form, 0.0.x-seconds-nanos. */
  transactionId: string;
  method: PayoutTriggerMethod;
  transfers: HbarTransfer[];
}

/** Builds, freezes and signs one payout trigger. The signer's signature must verify. */
export async function buildSignedPayoutTrigger(
  spec: PayoutTriggerSpec,
  signer: LedgerSigner,
): Promise<SignedPayoutTrigger> {
  const method = spec.method ?? DEFAULT_PAYOUT_TRIGGER_METHOD;
  const transfers = payoutTriggerTransfers(method, spec.account, spec.payer);
  const tx = new TransferTransaction()
    .setTransactionId(
      TransactionId.withValidStart(AccountId.fromString(spec.payer), Timestamp.fromDate(spec.validStart)),
    )
    .setNodeAccountIds([AccountId.fromString(entity(spec.submitNodeAccountId, "submit node"))])
    .setTransactionValidDuration(spec.validDurationSeconds ?? PAYOUT_TRIGGER_VALID_DURATION_S)
    .setMaxTransactionFee(
      Hbar.fromTinybars((spec.maxFeeTinybar ?? PAYOUT_TRIGGER_MAX_FEE_TINYBAR).toString()),
    )
    .setTransactionMemo(PAYOUT_TRIGGER_MEMO);
  for (const t of transfers)
    tx.addHbarTransfer(AccountId.fromString(t.account), Hbar.fromTinybars(t.amount.toString()));
  tx.freeze();
  const publicKey = PublicKey.fromString(signer.publicKey);
  await tx.signWith(publicKey, signer.sign);
  if (!publicKey.verifyTransaction(tx)) throw new Error("the signer's signature does not verify");
  const id = tx.transactionId;
  if (!id) throw new Error("no transaction ID");
  return { bytes: tx.toBytes(), transactionId: mirrorTransactionId(id), method, transfers };
}

export interface PayoutTriggerView {
  payer: string;
  memo: string;
  nodeAccountIds: string[];
  maxFeeTinybar: bigint;
  validDurationSeconds: number;
  /** As decoded from the bytes, 0-value entries included. */
  transfers: HbarTransfer[];
  signedBy: (publicKey: string) => boolean;
}

/** Decodes signed bytes as the network would and refuses anything but a CryptoTransfer. */
export function inspectPayoutTrigger(bytes: Uint8Array): PayoutTriggerView {
  const tx = Transaction.fromBytes(bytes);
  if (!(tx instanceof TransferTransaction)) throw new Error("not a CryptoTransfer");
  const payer = tx.transactionId?.accountId;
  if (!payer) throw new Error("transaction has no payer");
  return {
    payer: payer.toString(),
    memo: tx.transactionMemo,
    nodeAccountIds: (tx.nodeAccountIds ?? []).map((n) => n.toString()),
    maxFeeTinybar: BigInt(tx.maxTransactionFee?.toTinybars().toString() ?? "0"),
    validDurationSeconds: tx.transactionValidDuration,
    transfers: tx.hbarTransfersList.map((t) => ({
      account: t.accountId.toString(),
      amount: BigInt(t.amount.toTinybars().toString()),
    })),
    signedBy: (pk) => PublicKey.fromString(pk).verifyTransaction(tx),
  };
}

// ── Mirror check ─────────────────────────────────────────────────────────────

const RecordSchema = z.object({
  transaction_id: z.string(),
  consensus_timestamp: z.string().regex(/^\d+\.\d{9}$/),
  name: z.string(),
  result: z.string(),
  memo_base64: z.string().nullable(),
  charged_tx_fee: z.bigint(),
  nonce: z.bigint(),
  scheduled: z.boolean(),
  staking_reward_transfers: z.array(z.object({ account: z.string(), amount: z.bigint() })),
});
const RecordsSchema = z.object({ transactions: z.array(RecordSchema) });

export type PayoutTriggerConfirmation =
  | { state: "not-found" }
  | { state: "mismatch"; reason: string }
  | {
      /** Reached consensus but did not succeed: nothing was paid, the fee was still charged. */
      state: "failed";
      result: string;
      chargedFee: bigint;
      consensusTimestamp: string;
    }
  | {
      state: "confirmed";
      /** Σ staking_reward_transfers to the target account in the record (0 if nothing was pending). */
      rewardPaid: bigint;
      chargedFee: bigint;
      consensusTimestamp: string;
    };

export interface PayoutRecordCheck {
  /** Expected transaction memo; null skips the check. Default PAYOUT_TRIGGER_MEMO. */
  memo?: string | null;
}

/**
 * Reads a GET /api/v1/transactions/{id} body. Only the parent record (nonce 0, not scheduled) with
 * that transaction ID counts; a duplicate submission may add a second record, the first SUCCESS wins.
 */
export function readPayoutTriggerRecord(
  text: string,
  txId: string,
  account: string,
  check: PayoutRecordCheck = {},
): PayoutTriggerConfirmation {
  const records = RecordsSchema.parse(parseMirrorJson(text)).transactions.filter(
    (r) => r.transaction_id === txId && r.nonce === 0n && !r.scheduled,
  );
  const first = records[0];
  if (!first) return { state: "not-found" };
  const tx = records.find((r) => r.result === "SUCCESS") ?? first;
  if (tx.name !== "CRYPTOTRANSFER") return { state: "mismatch", reason: `transaction is ${tx.name}` };
  const memo = check.memo === undefined ? PAYOUT_TRIGGER_MEMO : check.memo;
  if (memo !== null) {
    const got = Buffer.from(tx.memo_base64 ?? "", "base64").toString("utf8");
    if (got !== memo) return { state: "mismatch", reason: `memo is "${got}", expected "${memo}"` };
  }
  if (tx.result !== "SUCCESS")
    return {
      state: "failed",
      result: tx.result,
      chargedFee: tx.charged_tx_fee,
      consensusTimestamp: tx.consensus_timestamp,
    };
  return {
    state: "confirmed",
    rewardPaid: tx.staking_reward_transfers
      .filter((t) => t.account === account)
      .reduce((s, t) => s + t.amount, 0n),
    chargedFee: tx.charged_tx_fee,
    consensusTimestamp: tx.consensus_timestamp,
  };
}

/** Confirms a sent trigger on the mirror and reads what it paid `account`. */
export async function confirmPayoutTrigger(
  mirror: Mirror,
  txId: string,
  account: string,
  check: PayoutRecordCheck = {},
): Promise<PayoutTriggerConfirmation> {
  let text: string;
  try {
    text = (await mirror.get(transactionPath(txId))).text;
  } catch (err) {
    if (isNotFound(err)) return { state: "not-found" };
    throw err;
  }
  return readPayoutTriggerRecord(text, txId, account, check);
}
