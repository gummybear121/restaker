/**
 * Gating test V2, part (b) (build plan Section 5, Phase 1): the fee for an extra signature. The same
 * CryptoUpdate body (an account memo change, funder pays) is sent for two fresh accounts:
 *   single  key = the funder key                         → 1 signature on the transaction
 *   multi   key = threshold 2 of [funder key, second key] → 2 signatures
 * and charged_tx_fee is read from each mirror record. The difference is the price of one signature,
 * which shows whether the ×9 network multiplier of simpleFeesSchedules.json applies to signature extras.
 * The second key is derived from the funder key (env.ts derivedKey), so it is never stored and a resumed
 * run can still sign. No waiting is involved: `run` does everything; `evaluate` re-reads (read-only).
 */
import { z } from "zod";
import { KeyList, PrivateKey } from "@hiero-ledger/sdk";
import { formatHbar, hbarToTinybar, parseMirrorJson } from "@restaker/core";
import type { TestSpec } from "./cli.ts";
import { derivedKey } from "./env.ts";
import { ExchangeRateSchema, type ExchangeRate } from "./mirror.ts";
import { BaseStateSchema, emptyBase, isFinal, retryIfFailed, succeeded, type TxStep } from "./state.ts";
import {
  PreconditionError,
  lastRead,
  pushRead,
  requireFunderBalance,
  resolvePending,
  stepRecord,
  submitStep,
  type Session,
  type StageReport,
} from "./steps.ts";
import { createAccount, memoUpdate, type TxSummary } from "./tx.ts";

export const V2_VARIANTS = ["single", "multi"] as const;
export type V2Variant = (typeof V2_VARIANTS)[number];
export const SECOND_KEY_LABEL = "restaker:v2b:second-key";
export const UPDATED_MEMO = "restaker V2b updated";
const CREATE_MAX_FEE = hbarToTinybar(5n);
const UPDATE_MAX_FEE = hbarToTinybar(2n);
const ACCOUNT_BALANCE = hbarToTinybar(1n);

export const V2StateSchema = BaseStateSchema.extend({
  test: z.literal("V2"),
  accounts: z.object({ single: z.string().optional(), multi: z.string().optional() }),
  /** Public key (DER) of the derived second key, for the evidence. */
  secondPublicKey: z.string().optional(),
});
export type V2State = z.infer<typeof V2StateSchema>;

export function initV2(funder: string, now: Date): V2State {
  return { ...emptyBase(funder, now), test: "V2", accounts: {} };
}

const report = (
  s: Session<V2State>,
  stage: string,
  lines: string[],
  extra: Partial<StageReport> = {},
): StageReport => ({
  test: "V2",
  stage,
  executed: s.ctx.execute,
  ranAt: s.ctx.now().toISOString(),
  lines,
  evidence: { accounts: s.state.accounts, secondPublicKey: s.state.secondPublicKey },
  ...extra,
});

function secondKey(s: Session<V2State>): PrivateKey {
  return s.ctx.funder.key ? derivedKey(s.ctx.funder.key, SECOND_KEY_LABEL) : PrivateKey.generateED25519();
}

function expectSigners(n: number) {
  return (summary: TxSummary) => {
    if (summary.signers.length !== n)
      throw new Error(`expected ${n} signature(s), found ${summary.signers.length}`);
  };
}

export async function v2Run(s: Session<V2State>): Promise<StageReport> {
  const st = s.state;
  const lines: string[] = [];
  const funder = s.ctx.funder;
  const second = secondKey(s);
  st.secondPublicKey = second.publicKey.toStringDer();
  const signers = (v: V2Variant) =>
    funder.key ? (v === "single" ? [funder.key] : [funder.key, second]) : [];

  if (!V2_VARIANTS.every((v) => isFinal(st.steps[`update:${v}`]))) {
    await requireFunderBalance(s, 2n * (ACCOUNT_BALANCE + CREATE_MAX_FEE + UPDATE_MAX_FEE));
  }
  for (const v of V2_VARIANTS) {
    if (st.accounts[v]) continue;
    const key = `create:${v}`;
    retryIfFailed(st, key);
    const out = await submitStep(s, {
      key,
      maxFeeTinybar: CREATE_MAX_FEE,
      memo: "restaker:v2b:setup",
      build: (f) =>
        createAccount(f, {
          key: v === "single" ? funder.publicKey : new KeyList([funder.publicKey, second.publicKey], 2),
          initialBalanceTinybar: ACCOUNT_BALANCE,
          accountMemo: `restaker V2b ${v}`,
        }),
      signers: () => (funder.key ? [funder.key] : []),
    });
    if (out.kind === "dry-run") {
      lines.push(`[dry run] ${key}: key ${out.summary.create?.key}`);
      continue;
    }
    const entity = out.record?.entity_id;
    if (!succeeded(out.step) || !entity)
      throw new PreconditionError(`${key} ended ${out.step.status}; re-run to retry`);
    st.accounts[v] = entity;
    s.save();
    lines.push(`${key}: ${entity} (${out.step.txId})`);
  }

  for (const v of V2_VARIANTS) {
    const account = st.accounts[v] ?? (s.ctx.execute ? undefined : "0.0.0");
    if (!account) throw new Error(`no ${v} account`);
    const n = v === "single" ? 1 : 2;
    const out = await submitStep(s, {
      key: `update:${v}`,
      maxFeeTinybar: UPDATE_MAX_FEE,
      memo: "restaker:v2b",
      build: (f) => memoUpdate(f, account, UPDATED_MEMO),
      signers: () => signers(v),
      check: expectSigners(n),
    });
    if (out.kind === "dry-run") {
      lines.push(
        `[dry run] update:${v}: ${out.summary.signers.length} signature(s), body ${out.summary.bodySizeBytes} bytes`,
      );
      continue;
    }
    lines.push(
      `update:${v}: ${out.step.txId} ${out.step.status}, charged_tx_fee ${out.record?.charged_tx_fee ?? "?"}`,
    );
  }
  if (!s.ctx.execute) return report(s, "run", lines);
  const { read } = await s.ctx.mirror.exchangeRate();
  pushRead(st, "exchange rate", read);
  s.save();
  const evaluated = await v2Evaluate(s);
  return { ...evaluated, stage: "run", lines: [...lines, ...evaluated.lines] };
}

/** USD for a tinybar amount at a mirror exchange rate, 8 decimals, rounded down. */
export function tinybarToUsd(tinybar: bigint, rate: ExchangeRate["current_rate"]): string {
  const scaled = (tinybar * rate.cent_equivalent * 1_000_000n) / (rate.hbar_equivalent * 100_000_000n); // 1e-8 USD units
  return formatHbar(scaled);
}

export interface V2Case {
  variant: V2Variant;
  account: string;
  transactionId: string;
  status: string;
  signatures: number;
  signers: string[];
  bodySizeBytes: number;
  chargedTxFee: bigint | undefined;
}

export async function v2Evaluate(s: Session<V2State>): Promise<StageReport> {
  const st = s.state;
  const cases: V2Case[] = [];
  const records: Record<string, unknown> = {};
  for (const v of V2_VARIANTS) {
    let step: TxStep | undefined = st.steps[`update:${v}`];
    if (step?.status === "pending") step = await resolvePending(s, step);
    if (!step) throw new PreconditionError(`update:${v} has not been sent: run run --execute`);
    const record = stepRecord(step);
    if (step.mirror) records[v] = parseMirrorJson(step.mirror.text);
    cases.push({
      variant: v,
      account: st.accounts[v] ?? "",
      transactionId: step.txId,
      status: step.status,
      signatures: step.summary.signers.length,
      signers: step.summary.signers,
      bodySizeBytes: step.summary.bodySizeBytes,
      chargedTxFee: record?.charged_tx_fee,
    });
  }
  const [single, multi] = cases;
  const passed = cases.every((c) => c.status === "SUCCESS" && c.chargedTxFee !== undefined);
  const delta =
    single?.chargedTxFee !== undefined && multi?.chargedTxFee !== undefined
      ? multi.chargedTxFee - single.chargedTxFee
      : undefined;
  const rateRead = lastRead(st, "exchange rate");
  const rate = rateRead ? ExchangeRateSchema.parse(parseMirrorJson(rateRead.text)).current_rate : undefined;
  const usd = (t: bigint | undefined) => (t !== undefined && rate ? tinybarToUsd(t, rate) : undefined);
  const fees = {
    singleSignature: single?.chargedTxFee,
    twoSignatures: multi?.chargedTxFee,
    extraSignature: delta,
    usd: {
      singleSignature: usd(single?.chargedTxFee),
      twoSignatures: usd(multi?.chargedTxFee),
      extraSignature: usd(delta),
    },
    exchangeRate: rate,
    note: "extraSignature is the price of one more signature on an otherwise identical CryptoUpdate. Compare it with the SIGNATURES extra in simpleFeesSchedules.json: about 1× means no network multiplier on signature extras; about 10× (node + 9× network) means the ×9 multiplier applies.",
  };
  const lines = cases.map(
    (c) =>
      `${c.variant}: ${c.transactionId} ${c.status}, ${c.signatures} signature(s), charged_tx_fee ${c.chargedTxFee ?? "?"} tinybar`,
  );
  lines.push(`extra signature: ${delta ?? "?"} tinybar (${usd(delta) ?? "?"} USD)`);
  lines.push(`V2(b) ${passed ? "PASS: SUCCESS and both fees recorded" : "FAIL"}`);
  const base = report(s, "evaluate", lines);
  return { ...base, passed, evidence: { ...base.evidence, fees, cases, records } };
}

export const V2_USAGE = `V2(b) on TESTNET: charged_tx_fee of a CryptoUpdate under a 2-of-2 key vs a 1-signature CryptoUpdate
usage: tsx apps/agent/src/verification/v2.ts <stage> [--state FILE] [--out FILE] [--execute]
stages:
  run       create both accounts, send both CryptoUpdates, read the fees (any time; resumable)
  evaluate  re-read the outcome from the state file (read-only)
env: TESTNET_FUNDER_ID; with --execute also TESTNET_FUNDER_KEY (DER, testnet only)
without --execute: builds and prints the transactions, sends nothing and writes no state`;

export const V2_SPEC: TestSpec<V2State> = {
  test: "V2",
  usage: V2_USAGE,
  schema: V2StateSchema,
  init: (funder, now) => initV2(funder, now),
  options: {},
  stages: {
    run: { run: v2Run, sends: true, creates: true },
    evaluate: { run: v2Evaluate, sends: false, creates: false },
  },
};
