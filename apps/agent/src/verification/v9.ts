/**
 * Gating test V9 (build plan Section 5, Phase 1): mainnet overrides in file 0.0.121.
 *
 * Usage (from the workspace root):
 *   tsx apps/agent/src/verification/v9.ts --out <evidence.json>              dry run: checks env, no network
 *   tsx apps/agent/src/verification/v9.ts --out <evidence.json> --execute    paid FileContentsQuery + store
 *   tsx apps/agent/src/verification/v9.ts --out <evidence.json> --from-file <bytes>   parse saved bytes, offline
 * Options: --network mainnet|testnet (default mainnet), --max-payment <tinybar> (default 10000000),
 *          --node 0.0.3 (repeatable; fewer nodes means fewer KMS payment signatures), --no-store.
 * Env (as apps/agent/src/config.ts): AGENT_ACCOUNT_ID (payer), KMS_OPERATOR_KEY_ID (its key), AWS_REGION,
 * DATABASE_URL (restaker_app; needed by --execute unless --no-store).
 *
 * The query payment is signed by the KMS operator key; no private key is read from disk or env. The
 * evidence keeps the file bytes (base64), so a paid read never has to be repeated to re-parse.
 * Exit codes: 0 dry run ready or V9 passed; 1 V9 ran but did not pass; 2 error; 64 usage or missing env.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { z } from "zod";
import { DEFAULT_STAKING_CONFIG, type StakingConfig } from "@restaker/core";
import { createDb, recordNetworkConfig, type NetworkConfigRecord } from "@restaker/db";
import {
  APPLICATION_PROPERTIES_FILE_ID,
  awsKms,
  compareWithEngine,
  DEFAULT_MAX_QUERY_PAYMENT,
  effectiveStakingConfig,
  kmsSigner,
  parseNetworkConfigFile,
  readNetworkConfigFile,
  sdkFileReader,
  type EngineComparison,
  type NetworkConfigValues,
  type PaidFileReader,
} from "@restaker/hedera";

const EnvSchema = z.object({
  AGENT_ACCOUNT_ID: z
    .string()
    .regex(/^0\.0\.\d+$/)
    .optional(),
  KMS_OPERATOR_KEY_ID: z.string().min(1).optional(),
  AWS_REGION: z.string().default("us-east-1"),
  DATABASE_URL: z.string().min(1).optional(),
});

export interface V9Env {
  agentAccountId?: string;
  kmsOperatorKeyId?: string;
  awsRegion: string;
  databaseUrl?: string;
}

export function parseV9Env(env: NodeJS.ProcessEnv): V9Env {
  const e = EnvSchema.parse(env);
  return {
    awsRegion: e.AWS_REGION,
    ...(e.AGENT_ACCOUNT_ID ? { agentAccountId: e.AGENT_ACCOUNT_ID } : {}),
    ...(e.KMS_OPERATOR_KEY_ID ? { kmsOperatorKeyId: e.KMS_OPERATOR_KEY_ID } : {}),
    ...(e.DATABASE_URL ? { databaseUrl: e.DATABASE_URL } : {}),
  };
}

export type V9Mode = "dry-run" | "execute" | "from-file";

export interface V9Args {
  mode: V9Mode;
  out: string;
  network: "mainnet" | "testnet";
  maxPayment: bigint;
  nodeAccountIds: string[];
  store: boolean;
  fromFile?: string;
}

export class V9UsageError extends Error {
  override name = "V9UsageError";
}

export function parseV9Args(argv: string[]): V9Args {
  const { values } = parseArgs({
    args: argv,
    options: {
      out: { type: "string" },
      execute: { type: "boolean", default: false },
      "from-file": { type: "string" },
      network: { type: "string", default: "mainnet" },
      "max-payment": { type: "string" },
      node: { type: "string", multiple: true },
      "no-store": { type: "boolean", default: false },
    },
  });
  if (!values.out) throw new V9UsageError("--out <evidence.json> is required");
  if (values.execute && values["from-file"])
    throw new V9UsageError("--execute and --from-file exclude each other");
  if (values.network !== "mainnet" && values.network !== "testnet")
    throw new V9UsageError("--network must be mainnet or testnet");
  const maxPaymentArg = values["max-payment"];
  if (maxPaymentArg !== undefined && !/^[1-9]\d*$/.test(maxPaymentArg))
    throw new V9UsageError("--max-payment must be a positive tinybar integer");
  const nodes = values.node ?? [];
  for (const n of nodes) if (!/^0\.0\.\d+$/.test(n)) throw new V9UsageError(`--node ${n} is not 0.0.x`);
  const fromFile = values["from-file"];
  return {
    mode: values.execute ? "execute" : fromFile ? "from-file" : "dry-run",
    out: values.out,
    network: values.network,
    maxPayment: maxPaymentArg ? BigInt(maxPaymentArg) : DEFAULT_MAX_QUERY_PAYMENT,
    nodeAccountIds: nodes,
    store: !values["no-store"],
    ...(fromFile ? { fromFile } : {}),
  };
}

/** What --execute still needs from the environment; empty means ready. */
export function missingForExecute(args: V9Args, env: V9Env): string[] {
  const missing: string[] = [];
  if (!env.agentAccountId) missing.push("AGENT_ACCOUNT_ID");
  if (!env.kmsOperatorKeyId) missing.push("KMS_OPERATOR_KEY_ID");
  if (args.store && !env.databaseUrl) missing.push("DATABASE_URL (or pass --no-store)");
  return missing;
}

/** Restaker-specific readings of the scheduling, batch and hooks values (inputs to V5 and V6). */
export interface V9Observations {
  cryptoUpdateSchedulable: boolean | null;
  cryptoApproveAllowanceSchedulable: boolean | null;
  maxExpirationFutureSeconds: number | null;
  atomicBatchEnabled: boolean | null;
  atomicBatchMaxTransactions: number | null;
  hooksEnabled: boolean | null;
}

export interface V9Evidence {
  test: "V9";
  ranAt: string;
  mode: V9Mode;
  network: "mainnet" | "testnet";
  fileId: string;
  plan: {
    payer: string | null;
    kmsOperatorKeyId: string | null;
    awsRegion: string;
    maxPaymentTinybar: bigint;
    nodeAccountIds: string[];
    store: boolean;
    /** Environment still missing for --execute. */
    missing: string[];
  };
  query?: { paymentTinybar: bigint; paymentTx: string | null };
  file?: {
    source: string;
    sha256: string;
    bytes: number;
    base64: string;
    settingCount: number;
    duplicates: string[];
  };
  values?: NetworkConfigValues;
  observations?: V9Observations;
  comparison?: EngineComparison;
  /** The engine config with the file's overrides applied (the V9 fallback when values differ). */
  effectiveConfig?: StakingConfig;
  stored?: { id: bigint; status: "inserted" | "unchanged" } | null;
  /** null for a dry run. */
  passed: { parsed: boolean; stored: boolean; engineEquals: boolean; overall: boolean } | null;
  error?: string;
}

export interface V9Deps {
  /** Builds the paid reader (KMS-signed in production). Only called by --execute. */
  makeReader: (args: V9Args, env: V9Env) => Promise<PaidFileReader>;
  /** Stores one read. Only called by --execute with storing on. */
  store: (env: V9Env, rec: NetworkConfigRecord) => Promise<{ id: bigint; status: "inserted" | "unchanged" }>;
  readFile: (path: string) => Uint8Array;
  engine: Readonly<StakingConfig>;
  now: () => Date;
}

export const defaultV9Deps: V9Deps = {
  async makeReader(args, env) {
    if (!env.agentAccountId || !env.kmsOperatorKeyId) throw new Error("payer env missing");
    const operator = await kmsSigner(awsKms(env.awsRegion), env.kmsOperatorKeyId);
    return sdkFileReader({
      network: args.network,
      accountId: env.agentAccountId,
      operator,
      ...(args.nodeAccountIds.length ? { nodeAccountIds: args.nodeAccountIds } : {}),
    });
  },
  async store(env, rec) {
    if (!env.databaseUrl) throw new Error("DATABASE_URL missing");
    const conn = createDb(env.databaseUrl);
    try {
      return await recordNetworkConfig(conn.db, rec);
    } finally {
      await conn.close();
    }
  },
  readFile: (path) => readFileSync(path),
  engine: DEFAULT_STAKING_CONFIG,
  now: () => new Date(),
};

function observe(v: NetworkConfigValues): V9Observations {
  const wl = v.scheduling.whitelist;
  return {
    cryptoUpdateSchedulable: wl ? wl.includes("CryptoUpdate") : null,
    cryptoApproveAllowanceSchedulable: wl ? wl.includes("CryptoApproveAllowance") : null,
    maxExpirationFutureSeconds: v.scheduling.maxExpirationFutureSeconds ?? null,
    atomicBatchEnabled: v.atomicBatch.isEnabled ?? null,
    atomicBatchMaxTransactions: v.atomicBatch.maxNumberOfTransactions ?? null,
    hooksEnabled: v.hooks.hooksEnabled ?? null,
  };
}

/**
 * Runs V9 and returns the evidence. Never throws for a failure after the plan is built: the error is
 * recorded in the evidence (with the file bytes, if the paid read got that far).
 */
export async function runV9(args: V9Args, env: V9Env, deps: V9Deps = defaultV9Deps): Promise<V9Evidence> {
  const ranAt = deps.now();
  const evidence: V9Evidence = {
    test: "V9",
    ranAt: ranAt.toISOString(),
    mode: args.mode,
    network: args.network,
    fileId: APPLICATION_PROPERTIES_FILE_ID,
    plan: {
      payer: env.agentAccountId ?? null,
      kmsOperatorKeyId: env.kmsOperatorKeyId ?? null,
      awsRegion: env.awsRegion,
      maxPaymentTinybar: args.maxPayment,
      nodeAccountIds: args.nodeAccountIds,
      /** Whether --execute stores (from-file never does). */
      store: args.mode !== "from-file" && args.store,
      missing: missingForExecute(args, env),
    },
    passed: null,
  };
  if (args.mode === "dry-run") return evidence;

  let parsed = false;
  let stored = false;
  let engineEquals = false;
  try {
    let bytes: Uint8Array;
    let source: string;
    let paymentTx: string | null = null;
    if (args.mode === "execute") {
      if (evidence.plan.missing.length > 0)
        throw new V9UsageError(`--execute needs ${evidence.plan.missing.join(", ")}`);
      const reader = await deps.makeReader(args, env);
      try {
        const read = await readNetworkConfigFile(reader, { maxPayment: args.maxPayment });
        bytes = read.bytes;
        paymentTx = read.paymentTx;
        evidence.query = { paymentTinybar: read.payment, paymentTx: read.paymentTx };
      } finally {
        reader.close();
      }
      source = `${args.network}:${APPLICATION_PROPERTIES_FILE_ID}`;
    } else {
      const path = args.fromFile ?? "";
      bytes = deps.readFile(path);
      source = `file:${resolve(path)}`;
    }
    evidence.file = {
      source,
      sha256: "",
      bytes: bytes.length,
      base64: Buffer.from(bytes).toString("base64"),
      settingCount: 0,
      duplicates: [],
    };

    const file = parseNetworkConfigFile(bytes);
    parsed = true;
    evidence.file = {
      ...evidence.file,
      sha256: file.sha256,
      settingCount: file.settingCount,
      duplicates: file.duplicates,
    };
    evidence.values = file.values;
    evidence.observations = observe(file.values);
    evidence.comparison = compareWithEngine(file.values, deps.engine);
    engineEquals = evidence.comparison.equal;
    if (!engineEquals) evidence.effectiveConfig = effectiveStakingConfig(file.values, deps.engine);

    if (args.mode === "execute" && args.store) {
      evidence.stored = await deps.store(env, {
        readAt: ranAt,
        source,
        settings: file.settings,
        ...(Object.keys(file.data).length > 0 ? { data: file.data } : {}),
        ...(paymentTx ? { paymentTx } : {}),
        sha256: file.sha256,
      });
      stored = true;
    } else evidence.stored = null;
  } catch (err) {
    evidence.error = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
  }
  evidence.passed = { parsed, stored, engineEquals, overall: parsed && stored && engineEquals };
  return evidence;
}

/** JSON with bigint as decimal strings (exact, and parseable without loss). */
export function stringifyEvidence(e: V9Evidence): string {
  return `${JSON.stringify(e, (_k, v: unknown) => (typeof v === "bigint" ? v.toString() : v), 1)}\n`;
}

export function summarize(e: V9Evidence): string[] {
  const lines = [`V9 ${e.mode} on ${e.network} ${e.fileId}`];
  if (e.mode === "dry-run") {
    lines.push(
      `  payer ${e.plan.payer ?? "(unset)"}, KMS key ${e.plan.kmsOperatorKeyId ?? "(unset)"}, max payment ${e.plan.maxPaymentTinybar} tinybar`,
      e.plan.missing.length ? `  --execute needs: ${e.plan.missing.join(", ")}` : "  ready for --execute",
    );
    return lines;
  }
  if (e.query)
    lines.push(`  paid ${e.query.paymentTinybar} tinybar (payment tx ${e.query.paymentTx ?? "unknown"})`);
  if (e.file) lines.push(`  ${e.file.bytes} bytes, ${e.file.settingCount} settings, sha256 ${e.file.sha256}`);
  for (const r of e.comparison?.rows ?? [])
    lines.push(
      `  ${r.status.padEnd(14)} ${r.property}: engine ${r.engine}, network ${r.network ?? "(default)"}`,
    );
  if (e.observations) lines.push(`  observations ${JSON.stringify(e.observations)}`);
  if (e.stored) lines.push(`  network_config row ${e.stored.id} (${e.stored.status})`);
  if (e.error) lines.push(`  error: ${e.error}`);
  const p = e.passed;
  if (p)
    lines.push(
      `  parsed ${p.parsed}, stored ${p.stored}, engine equals ${p.engineEquals} → ${p.overall ? "PASS" : "NOT PASSED"}`,
    );
  return lines;
}

export async function main(
  argv: string[],
  rawEnv: NodeJS.ProcessEnv,
  deps: V9Deps = defaultV9Deps,
  write: (line: string) => void = (l) => process.stdout.write(`${l}\n`),
): Promise<number> {
  let args: V9Args;
  let env: V9Env;
  try {
    args = parseV9Args(argv);
    env = parseV9Env(rawEnv);
  } catch (err) {
    write(`usage error: ${err instanceof Error ? err.message : String(err)}`);
    return 64;
  }
  if (args.mode === "execute") {
    const missing = missingForExecute(args, env);
    if (missing.length > 0) {
      write(`--execute needs ${missing.join(", ")}; nothing was queried`);
      return 64;
    }
  }
  const evidence = await runV9(args, env, deps);
  const out = resolve(args.out);
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, stringifyEvidence(evidence));
  for (const l of summarize(evidence)) write(l);
  write(`  evidence → ${out}`);
  if (!evidence.passed) return 0;
  if (evidence.error) return 2;
  if (args.mode === "from-file") return evidence.passed.parsed && evidence.passed.engineEquals ? 0 : 1;
  return evidence.passed.overall ? 0 : 1;
}

const entry = process.argv[1];
if (entry !== undefined && import.meta.url === pathToFileURL(resolve(entry)).href) {
  process.exitCode = await main(process.argv.slice(2), process.env);
}
