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
 * Fee collection on Hedera (build plan Section 3.2, Phase 2 task F3 and F4).
 *
 * Allowance pull: a CryptoTransfer that moves the assessed fee from the holder to the fee account
 * through the holder's HIP-336 HBAR allowance (`addApprovedHbarTransfer`). The agent (the spender) is
 * payer and only signer; the holder never signs. One node, valid 120 s, memo `restaker:fee:<id>`.
 *
 * Invoice (Ledger holders, who cannot sign CryptoApproveAllowance): an unsigned CryptoTransfer the
 * holder pays and signs in their wallet, found later on the mirror by its memo.
 *
 * Mainnet stays in shadow mode until the Phase 4 legal gate: the pull builder only accepts
 * `network: "testnet"`, in the type and at run time, so no mainnet pull can be signed by this code.
 */

/** Networks on which a fee pull may be signed. Mainnet joins only after the Phase 4 legal gate. */
export const FEE_PULL_NETWORKS = ["testnet"] as const;
export type FeePullNetwork = (typeof FEE_PULL_NETWORKS)[number];

export class FeePullNetworkError extends Error {
  override name = "FeePullNetworkError";
}

/** Throws unless fee pulls may be signed on `network` (mainnet runs in shadow mode). */
export function assertFeePullNetwork(network: string): asserts network is FeePullNetwork {
  if (!(FEE_PULL_NETWORKS as readonly string[]).includes(network)) {
    throw new FeePullNetworkError(
      `fee pulls are not allowed on ${network}: mainnet runs in shadow mode until the Phase 4 legal gate`,
    );
  }
}

export const FEE_MEMO_PREFIX = "restaker:fee:";
/** Hedera's transaction memo limit, in UTF-8 bytes. */
export const MAX_MEMO_BYTES = 100;
export const FEE_PULL_VALID_DURATION_S = 120;
/** 0.02 HBAR: about 5x the fee of a real approved CryptoTransfer (3,899,533 tinybar is a large one). */
export const FEE_PULL_MAX_FEE_TINYBAR = 2_000_000n;

const ENTITY = /^0\.0\.\d+$/;

function entity(id: string, what: string): string {
  if (!ENTITY.test(id)) throw new Error(`${what} must be a 0.0.x ID: ${id}`);
  return id;
}

/** `restaker:fee:<assessment id>`, at most 100 UTF-8 bytes. */
export function feeMemo(assessmentId: string): string {
  if (assessmentId.length === 0) throw new RangeError("assessment ID is empty");
  const memo = `${FEE_MEMO_PREFIX}${assessmentId}`;
  const size = Buffer.byteLength(memo, "utf8");
  if (size > MAX_MEMO_BYTES)
    throw new RangeError(`fee memo is ${size} bytes; the limit is ${MAX_MEMO_BYTES}`);
  return memo;
}

// ── Allowance read ───────────────────────────────────────────────────────────

const AllowanceSchema = z.object({
  owner: z.string(),
  spender: z.string(),
  /** Remaining allowance, tinybar. */
  amount: z.bigint(),
  amount_granted: z.bigint(),
  timestamp: z.object({ from: z.string(), to: z.string().nullable() }),
});
const AllowancesSchema = z.object({
  allowances: z.array(AllowanceSchema),
  links: z.object({ next: z.string().nullable() }),
});

export interface CryptoAllowance {
  owner: string;
  spender: string;
  /** What the spender may still transfer, tinybar. */
  remaining: bigint;
  /** What the owner approved, tinybar. */
  granted: bigint;
  /** Consensus timestamp of the approval. */
  since: string;
}

export function allowancePath(owner: string, spender: string): string {
  return (
    `/api/v1/accounts/${entity(owner, "owner")}/allowances/crypto` +
    `?spender.id=${entity(spender, "spender")}&limit=1`
  );
}

/** Reads the owner's HBAR allowance to `spender` from a mirror body; undefined when there is none. */
export function readCryptoAllowance(
  text: string,
  owner: string,
  spender: string,
): CryptoAllowance | undefined {
  const rows = AllowancesSchema.parse(parseMirrorJson(text)).allowances.filter(
    (a) => a.owner === owner && a.spender === spender,
  );
  if (rows.length > 1) throw new Error(`mirror lists ${rows.length} allowances from ${owner} to ${spender}`);
  const a = rows[0];
  if (!a) return undefined;
  if (a.amount < 0n || a.amount_granted < 0n) throw new Error(`negative allowance from ${owner}`);
  return { owner, spender, remaining: a.amount, granted: a.amount_granted, since: a.timestamp.from };
}

/** The current allowance from the mirror. A deleted allowance reads as undefined (none). */
export async function fetchCryptoAllowance(
  mirror: Mirror,
  owner: string,
  spender: string,
): Promise<CryptoAllowance | undefined> {
  const res = await mirror.get(allowancePath(owner, spender));
  return readCryptoAllowance(res.text, owner, spender);
}

// ── The pull ─────────────────────────────────────────────────────────────────

export interface FeePullSpec {
  /** Only testnet until the Phase 4 legal gate; mainnet is refused. */
  network: FeePullNetwork;
  /** The holder: owner of the allowance, debited through it. */
  holder: string;
  /** The agent account: the allowance's spender, payer and only signer. */
  spender: string;
  /** Receives the fee; may be the agent account itself. */
  feeAccount: string;
  /** Tinybar to pull: positive, already limited by the spend-limit policy. */
  amount: bigint;
  /** fee_assessments.id; goes into the memo. */
  assessmentId: string;
  submitNodeAccountId: string;
  validStart: Date;
  validDurationSeconds?: number;
  maxFeeTinybar?: bigint;
}

export interface SignedFeePull {
  bytes: Uint8Array;
  /** Mirror-node form, 0.0.x-seconds-nanos. */
  transactionId: string;
  memo: string;
  amount: bigint;
}

/** Builds, freezes and signs one approved transfer. The signer's signature must verify. */
export async function buildSignedFeePull(spec: FeePullSpec, signer: LedgerSigner): Promise<SignedFeePull> {
  assertFeePullNetwork(spec.network);
  const holder = entity(spec.holder, "holder");
  const spender = entity(spec.spender, "spender");
  const feeAccount = entity(spec.feeAccount, "fee account");
  if (holder === spender || holder === feeAccount)
    throw new Error(`the holder ${holder} cannot be the agent or the fee account`);
  if (spec.amount <= 0n) throw new RangeError(`a fee pull must be positive: ${spec.amount}`);
  const memo = feeMemo(spec.assessmentId);
  const tx = new TransferTransaction()
    .setTransactionId(
      TransactionId.withValidStart(AccountId.fromString(spender), Timestamp.fromDate(spec.validStart)),
    )
    .setNodeAccountIds([AccountId.fromString(entity(spec.submitNodeAccountId, "submit node"))])
    .setTransactionValidDuration(spec.validDurationSeconds ?? FEE_PULL_VALID_DURATION_S)
    .setMaxTransactionFee(Hbar.fromTinybars((spec.maxFeeTinybar ?? FEE_PULL_MAX_FEE_TINYBAR).toString()))
    .setTransactionMemo(memo)
    .addApprovedHbarTransfer(AccountId.fromString(holder), Hbar.fromTinybars((-spec.amount).toString()))
    .addHbarTransfer(AccountId.fromString(feeAccount), Hbar.fromTinybars(spec.amount.toString()));
  tx.freeze();
  const publicKey = PublicKey.fromString(signer.publicKey);
  await tx.signWith(publicKey, signer.sign);
  if (!publicKey.verifyTransaction(tx)) throw new Error("the signer's signature does not verify");
  const id = tx.transactionId;
  if (!id) throw new Error("no transaction ID");
  return { bytes: tx.toBytes(), transactionId: mirrorTransactionId(id), memo, amount: spec.amount };
}

export interface FeeTransferView {
  payer: string;
  memo: string;
  nodeAccountIds: string[];
  maxFeeTinybar: bigint;
  validDurationSeconds: number;
  transfers: { account: string; amount: bigint; approved: boolean }[];
  signedBy: (publicKey: string) => boolean;
}

/** Decodes transaction bytes (a pull or an invoice) as the network would; refuses anything else. */
export function inspectFeeTransfer(bytes: Uint8Array): FeeTransferView {
  const tx = Transaction.fromBytes(bytes);
  if (!(tx instanceof TransferTransaction)) throw new Error("not a CryptoTransfer");
  const payer = tx.transactionId?.accountId;
  if (!payer) throw new Error("transaction has no payer");
  if (tx.tokenTransfers.size > 0 || tx.nftTransfers.size > 0) throw new Error("carries token transfers");
  return {
    payer: payer.toString(),
    memo: tx.transactionMemo,
    nodeAccountIds: (tx.nodeAccountIds ?? []).map((n) => n.toString()),
    maxFeeTinybar: BigInt(tx.maxTransactionFee?.toTinybars().toString() ?? "0"),
    validDurationSeconds: tx.transactionValidDuration,
    transfers: tx.hbarTransfersList.map((t) => ({
      account: t.accountId.toString(),
      amount: BigInt(t.amount.toTinybars().toString()),
      approved: t.isApproved,
    })),
    signedBy: (pk) => PublicKey.fromString(pk).verifyTransaction(tx),
  };
}

// ── Ledger invoice ───────────────────────────────────────────────────────────

export interface FeeInvoiceSpec {
  /** The holder pays the network fee and signs in their wallet. */
  holder: string;
  feeAccount: string;
  /** The assessed fee, tinybar. */
  amount: bigint;
  assessmentId: string;
  submitNodeAccountId: string;
  validStart: Date;
  validDurationSeconds?: number;
  maxFeeTinybar?: bigint;
}

export interface FeeInvoice {
  /** Frozen, unsigned bytes for the holder's wallet. */
  bytes: Uint8Array;
  transactionId: string;
  memo: string;
}

/**
 * A monthly invoice for a Ledger holder: an ordinary transfer of the assessed fee from the holder to
 * the fee account, holder as payer, frozen and unsigned. Payment is voluntary (Section 3.2).
 */
export function buildFeeInvoice(spec: FeeInvoiceSpec): FeeInvoice {
  const holder = entity(spec.holder, "holder");
  const feeAccount = entity(spec.feeAccount, "fee account");
  if (holder === feeAccount) throw new Error("the holder cannot be the fee account");
  if (spec.amount <= 0n) throw new RangeError(`an invoice must be positive: ${spec.amount}`);
  const memo = feeMemo(spec.assessmentId);
  const tx = new TransferTransaction()
    .setTransactionId(
      TransactionId.withValidStart(AccountId.fromString(holder), Timestamp.fromDate(spec.validStart)),
    )
    .setNodeAccountIds([AccountId.fromString(entity(spec.submitNodeAccountId, "submit node"))])
    .setTransactionValidDuration(spec.validDurationSeconds ?? FEE_PULL_VALID_DURATION_S)
    .setMaxTransactionFee(Hbar.fromTinybars((spec.maxFeeTinybar ?? FEE_PULL_MAX_FEE_TINYBAR).toString()))
    .setTransactionMemo(memo)
    .addHbarTransfer(AccountId.fromString(holder), Hbar.fromTinybars((-spec.amount).toString()))
    .addHbarTransfer(AccountId.fromString(feeAccount), Hbar.fromTinybars(spec.amount.toString()));
  tx.freeze();
  const id = tx.transactionId;
  if (!id) throw new Error("no transaction ID");
  return { bytes: tx.toBytes(), transactionId: mirrorTransactionId(id), memo };
}

// ── Mirror checks ────────────────────────────────────────────────────────────

const TransferSchema = z.object({ account: z.string(), amount: z.bigint(), is_approval: z.boolean() });
const RecordSchema = z.object({
  transaction_id: z.string(),
  consensus_timestamp: z.string().regex(/^\d+\.\d{9}$/),
  name: z.string(),
  result: z.string(),
  memo_base64: z.string().nullable(),
  charged_tx_fee: z.bigint(),
  nonce: z.bigint(),
  scheduled: z.boolean(),
  transfers: z.array(TransferSchema),
  staking_reward_transfers: z.array(z.object({ account: z.string(), amount: z.bigint() })),
});
type FeeRecord = z.infer<typeof RecordSchema>;
const RecordsSchema = z.object({ transactions: z.array(RecordSchema) });

export interface FeeTransferExpectation {
  holder: string;
  feeAccount: string;
  memo: string;
}

export type FeePullConfirmation =
  | { state: "not-found" }
  | { state: "mismatch"; reason: string }
  | {
      /** Reached consensus but did not succeed: nothing moved, the agent was still charged. */
      state: "failed";
      result: string;
      chargedFee: bigint;
      consensusTimestamp: string;
    }
  | {
      state: "confirmed";
      /** Tinybar that left the holder through the allowance and reached the fee account. */
      amount: bigint;
      chargedFee: bigint;
      consensusTimestamp: string;
    };

const memoOf = (r: FeeRecord) => Buffer.from(r.memo_base64 ?? "", "base64").toString("utf8");
const payerOf = (txId: string) => txId.split("-")[0] ?? "";
const sum = (xs: readonly { amount: bigint }[]) => xs.reduce((s, x) => s + x.amount, 0n);

/**
 * Net movement of a fee transfer as the record shows it. Record transfer lists are aggregated per
 * account and include the network fee and any staking reward the transfer itself paid out (it changes
 * the holder's balance), so both are taken out: what the holder lost to the transfer must equal what
 * the fee account gained from it.
 */
function feeMovement(
  r: FeeRecord,
  e: FeeTransferExpectation,
): { paid: bigint; received: bigint; approved: boolean } {
  const payer = payerOf(r.transaction_id);
  const of = (account: string) => r.transfers.filter((t) => t.account === account);
  const reward = (account: string) => sum(r.staking_reward_transfers.filter((t) => t.account === account));
  const feeIfPayer = (account: string) => (account === payer ? r.charged_tx_fee : 0n);
  return {
    paid: reward(e.holder) - sum(of(e.holder)) - feeIfPayer(e.holder),
    received: sum(of(e.feeAccount)) - reward(e.feeAccount) + feeIfPayer(e.feeAccount),
    approved: of(e.holder).some((t) => t.is_approval && t.amount < 0n),
  };
}

/** The parent record (nonce 0, not scheduled) for the ID; a duplicate submission's SUCCESS wins. */
function parentRecord(text: string, txId: string): FeeRecord | undefined {
  const records = RecordsSchema.parse(parseMirrorJson(text)).transactions.filter(
    (r) => r.transaction_id === txId && r.nonce === 0n && !r.scheduled,
  );
  return records.find((r) => r.result === "SUCCESS") ?? records[0];
}

/**
 * Reads a GET /api/v1/transactions/{id} body for a pull of `amount`. Confirmed only when the record
 * is our CryptoTransfer (memo), the holder's debit went through the allowance, and exactly `amount`
 * moved from the holder to the fee account.
 */
export function readFeePullRecord(
  text: string,
  txId: string,
  expect: FeeTransferExpectation & { amount: bigint },
): FeePullConfirmation {
  const r = parentRecord(text, txId);
  if (!r) return { state: "not-found" };
  if (r.name !== "CRYPTOTRANSFER") return { state: "mismatch", reason: `transaction is ${r.name}` };
  const memo = memoOf(r);
  if (memo !== expect.memo)
    return { state: "mismatch", reason: `memo is "${memo}", expected "${expect.memo}"` };
  if (r.result !== "SUCCESS")
    return {
      state: "failed",
      result: r.result,
      chargedFee: r.charged_tx_fee,
      consensusTimestamp: r.consensus_timestamp,
    };
  const m = feeMovement(r, expect);
  if (!m.approved) return { state: "mismatch", reason: `no approved debit from ${expect.holder}` };
  if (m.paid !== m.received)
    return { state: "mismatch", reason: `holder paid ${m.paid}, fee account received ${m.received}` };
  if (m.paid !== expect.amount)
    return { state: "mismatch", reason: `moved ${m.paid}, the pull was for ${expect.amount}` };
  return {
    state: "confirmed",
    amount: m.paid,
    chargedFee: r.charged_tx_fee,
    consensusTimestamp: r.consensus_timestamp,
  };
}

/** Confirms a sent pull on the mirror. */
export async function confirmFeePull(
  mirror: Mirror,
  txId: string,
  expect: FeeTransferExpectation & { amount: bigint },
): Promise<FeePullConfirmation> {
  let text: string;
  try {
    text = (await mirror.get(transactionPath(txId))).text;
  } catch (err) {
    if (isNotFound(err)) return { state: "not-found" };
    throw err;
  }
  return readFeePullRecord(text, txId, expect);
}

export interface FeeInvoicePayment {
  /** The holder's transaction. */
  txId: string;
  /** Tinybar that reached the fee account. */
  amount: bigint;
  consensusTimestamp: string;
}

export function invoicePaymentsPath(holder: string, fromSeconds: number): string {
  if (!Number.isSafeInteger(fromSeconds) || fromSeconds < 0) throw new RangeError(`bad time ${fromSeconds}`);
  return (
    `/api/v1/transactions?account.id=${entity(holder, "holder")}&transactiontype=CRYPTOTRANSFER` +
    `&result=success&timestamp=gte:${fromSeconds}.000000000&order=asc&limit=100`
  );
}

/**
 * Finds the first successful invoice payment in a page of the holder's transactions: paid by the
 * holder, with the invoice memo, and a positive amount from the holder to the fee account.
 */
export function readInvoicePayment(
  texts: readonly string[],
  expect: FeeTransferExpectation,
): FeeInvoicePayment | undefined {
  for (const text of texts) {
    for (const r of RecordsSchema.parse(parseMirrorJson(text)).transactions) {
      if (r.name !== "CRYPTOTRANSFER" || r.result !== "SUCCESS" || r.nonce !== 0n || r.scheduled) continue;
      if (payerOf(r.transaction_id) !== expect.holder || memoOf(r) !== expect.memo) continue;
      const m = feeMovement(r, expect);
      if (m.received <= 0n || m.paid !== m.received) continue;
      return { txId: r.transaction_id, amount: m.received, consensusTimestamp: r.consensus_timestamp };
    }
  }
  return undefined;
}

/** Looks for the holder's payment of an invoice from `fromSeconds` on (every page). */
export async function findFeeInvoicePayment(
  mirror: Mirror,
  expect: FeeTransferExpectation,
  fromSeconds: number,
): Promise<FeeInvoicePayment | undefined> {
  const pages = await mirror.getAllPages(invoicePaymentsPath(expect.holder, fromSeconds));
  return readInvoicePayment(
    pages.map((p) => p.text),
    expect,
  );
}
