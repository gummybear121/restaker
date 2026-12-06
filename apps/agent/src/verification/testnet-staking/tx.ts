/**
 * Transaction builders for the testnet staking tests. Every builder takes an explicit frame (payer,
 * valid start, node account IDs, max fee), so the transaction ID is known before anything is sent and
 * the state file can record it first: a crash between submit and save is resolved from the mirror.
 * describeTx reads a frozen transaction back from its bytes, which is what the tests inspect.
 */
import { z } from "zod";
import {
  AccountCreateTransaction,
  AccountId,
  AccountUpdateTransaction,
  Hbar,
  KeyList,
  PrivateKey,
  PublicKey,
  Timestamp,
  Transaction,
  TransactionId,
  TransferTransaction,
  type Key,
} from "@hiero-ledger/sdk";
import { mirrorTxId } from "./mirror.ts";

export interface TxFrame {
  payer: string;
  validStart: Date;
  nodeAccountIds: readonly string[];
  maxFeeTinybar: bigint;
  memo?: string;
  validDurationSeconds?: number;
}

export const DEFAULT_VALID_DURATION_SECONDS = 120;

function framed<T extends Transaction>(tx: T, f: TxFrame): T {
  if (f.nodeAccountIds.length === 0) throw new Error("at least one node account ID is required");
  tx.setTransactionId(
    TransactionId.withValidStart(AccountId.fromString(f.payer), Timestamp.fromDate(f.validStart)),
  );
  tx.setNodeAccountIds(f.nodeAccountIds.map((n) => AccountId.fromString(n)));
  tx.setMaxTransactionFee(Hbar.fromTinybars(f.maxFeeTinybar.toString()));
  tx.setTransactionValidDuration(f.validDurationSeconds ?? DEFAULT_VALID_DURATION_SECONDS);
  if (f.memo !== undefined) tx.setTransactionMemo(f.memo);
  return tx;
}

/**
 * V7: a CryptoTransfer whose every entry is 0 tinybar, e.g. [{X,0},{Y,0}] or [{X,0}]. Nothing is
 * debited, so only the payer signs. The SDK keeps 0-value entries on the wire.
 */
export function zeroValueTransfer(f: TxFrame, accounts: readonly string[]): TransferTransaction {
  if (accounts.length === 0) throw new Error("a transfer needs at least one account");
  if (new Set(accounts).size !== accounts.length) throw new Error("an account appears twice");
  const tx = framed(new TransferTransaction(), f);
  for (const a of accounts) tx.addHbarTransfer(AccountId.fromString(a), Hbar.fromTinybars(0));
  return tx.freeze();
}

/** The fallback trigger: `amount` tinybar from `from` (who signs) to `to`. */
export function tinybarTransfer(f: TxFrame, from: string, to: string, amount = 1n): TransferTransaction {
  if (amount <= 0n) throw new RangeError("amount must be positive");
  return framed(new TransferTransaction(), f)
    .addHbarTransfer(AccountId.fromString(from), Hbar.fromTinybars((-amount).toString()))
    .addHbarTransfer(AccountId.fromString(to), Hbar.fromTinybars(amount.toString()))
    .freeze();
}

export interface CreateSpec {
  key: Key;
  initialBalanceTinybar: bigint;
  /** Staked at creation; omit for an unstaked account. */
  stakedNodeId?: number;
  accountMemo: string;
}

export function createAccount(f: TxFrame, spec: CreateSpec): AccountCreateTransaction {
  const tx = framed(new AccountCreateTransaction(), f)
    .setKeyWithoutAlias(spec.key)
    .setInitialBalance(Hbar.fromTinybars(spec.initialBalanceTinybar.toString()))
    .setAccountMemo(spec.accountMemo);
  if (spec.stakedNodeId !== undefined) tx.setStakedNodeId(spec.stakedNodeId);
  return tx.freeze();
}

/** V8: change staked_node_id only (the move under test). */
export function moveStake(f: TxFrame, account: string, nodeId: number): AccountUpdateTransaction {
  return framed(new AccountUpdateTransaction(), f)
    .setAccountId(AccountId.fromString(account))
    .setStakedNodeId(nodeId)
    .freeze();
}

/** V2(b): the same CryptoUpdate body for a 1-key and a 2-of-2 account: an account memo change. */
export function memoUpdate(f: TxFrame, account: string, accountMemo: string): AccountUpdateTransaction {
  return framed(new AccountUpdateTransaction(), f)
    .setAccountId(AccountId.fromString(account))
    .setAccountMemo(accountMemo)
    .freeze();
}

export async function signWith<T extends Transaction>(tx: T, keys: readonly PrivateKey[]): Promise<T> {
  for (const k of keys) await tx.sign(k);
  return tx;
}

export const TxSummarySchema = z.object({
  kind: z.enum(["CryptoTransfer", "CryptoCreateAccount", "CryptoUpdateAccount", "other"]),
  transactionId: z.string(),
  payer: z.string(),
  validStart: z.string(),
  validDurationSeconds: z.number(),
  nodeAccountIds: z.array(z.string()),
  maxFeeTinybar: z.string(),
  memo: z.string(),
  transfers: z.array(z.object({ account: z.string(), amount: z.string() })).optional(),
  create: z
    .object({
      key: z.string(),
      initialBalanceTinybar: z.string(),
      stakedNodeId: z.number().nullable(),
      accountMemo: z.string(),
    })
    .optional(),
  update: z
    .object({ account: z.string(), stakedNodeId: z.number().nullable(), accountMemo: z.string().nullable() })
    .optional(),
  /** Public keys (DER hex) with a signature on every node's copy of the body. */
  signers: z.array(z.string()),
  /** Encoded TransactionBody size, bytes (fees depend on it, so V2 records it). */
  bodySizeBytes: z.number(),
});
export type TxSummary = z.infer<typeof TxSummarySchema>;

/** Human-readable key: a public key, or "threshold t of [k1, k2]". */
export function describeKey(key: Key | null | undefined): string {
  if (!key) return "none";
  if (key instanceof PublicKey) return key.toStringDer();
  if (key instanceof PrivateKey) return key.publicKey.toStringDer();
  if (key instanceof KeyList) {
    const parts = key.toArray().map((k) => describeKey(k));
    return `threshold ${key.threshold ?? parts.length} of [${parts.join(", ")}]`;
  }
  return key.constructor.name;
}

function signersOf(tx: Transaction): string[] {
  const perNode: Set<string>[] = [];
  for (const byTx of tx.getSignatures().values()) {
    const s = new Set<string>();
    for (const pairs of byTx.values()) for (const pk of pairs.keys()) s.add(pk.toStringDer());
    perNode.push(s);
  }
  const [first, ...rest] = perNode;
  if (!first) return [];
  return [...first].filter((k) => rest.every((s) => s.has(k))).sort();
}

/** Reads a frozen transaction back from its bytes, as the network would decode it. */
export function describeTx(tx: Transaction): TxSummary {
  if (!tx.isFrozen()) throw new Error("describeTx needs a frozen transaction");
  const rt = Transaction.fromBytes(tx.toBytes());
  const id = rt.transactionId;
  if (!id?.accountId || !id.validStart) throw new Error("transaction has no ID");
  const base = {
    transactionId: mirrorTxId(id.toString()),
    payer: id.accountId.toString(),
    validStart: id.validStart.toDate().toISOString(),
    validDurationSeconds: rt.transactionValidDuration,
    nodeAccountIds: (rt.nodeAccountIds ?? []).map((n) => n.toString()),
    maxFeeTinybar: rt.maxTransactionFee?.toTinybars().toString() ?? "0",
    memo: rt.transactionMemo,
    signers: signersOf(rt),
    bodySizeBytes: rt.bodySize,
  };
  if (rt instanceof TransferTransaction) {
    return {
      kind: "CryptoTransfer",
      ...base,
      transfers: rt.hbarTransfersList.map((t) => ({
        account: t.accountId.toString(),
        amount: t.amount.toTinybars().toString(),
      })),
    };
  }
  if (rt instanceof AccountCreateTransaction) {
    return {
      kind: "CryptoCreateAccount",
      ...base,
      create: {
        key: describeKey(rt.key),
        initialBalanceTinybar: rt.initialBalance?.toTinybars().toString() ?? "0",
        stakedNodeId: rt.stakedNodeId === null ? null : Number(rt.stakedNodeId.toString()),
        accountMemo: rt.accountMemo ?? "",
      },
    };
  }
  if (rt instanceof AccountUpdateTransaction) {
    return {
      kind: "CryptoUpdateAccount",
      ...base,
      update: {
        account: rt.accountId?.toString() ?? "",
        stakedNodeId: rt.stakedNodeId === null ? null : Number(rt.stakedNodeId.toString()),
        accountMemo: rt.accountMemo,
      },
    };
  }
  return { kind: "other", ...base };
}
