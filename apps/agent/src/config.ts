import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { z } from "zod";
import type { MirrorSource } from "@restaker/hedera";
import { PUBLIC_MAINNET_MIRROR } from "@restaker/hedera";
import { type KindedSigner, parseLocalKey, PRIVATE_KEY_ENV } from "./signers.ts";

const SourceSchema = z.object({
  name: z.string().min(1),
  baseUrl: z.url(),
  headers: z.record(z.string(), z.string()).optional(),
});

const EnvSchema = z.object({
  RESTAKER_ARCHIVE_DIR: z.string().default("data/archive"),
  /**
   * Ordered mirror sources as JSON, primary first, e.g. Hgraph then the public mirror
   * (build plan Section 3.4). The public mainnet mirror is appended if not listed.
   */
  MIRROR_SOURCES: z.string().optional(),
  LOG_LEVEL: z.enum(["trace", "debug", "info", "warn", "error", "fatal"]).default("info"),
  /** Application role (restaker_app). Optional until the database is in use. */
  DATABASE_URL: z.string().optional(),
  /** The agent's own account, once created (after V11). Enables the low-balance alert. */
  AGENT_ACCOUNT_ID: z
    .string()
    .regex(/^0\.0\.\d+$/)
    .optional(),
  /** HCS ledger topic (task F1), once created after V11. */
  LEDGER_TOPIC_ID: z
    .string()
    .regex(/^0\.0\.\d+$/)
    .optional(),
  /** KMS key ID or ARN of the ledger submit key (Section 3.6). */
  KMS_LEDGER_KEY_ID: z.string().min(1).optional(),
  /** KMS key ID or ARN of the agent's operator key (Section 3.6). */
  KMS_OPERATOR_KEY_ID: z.string().min(1).optional(),
  /**
   * Testnet only, instead of KMS_OPERATOR_KEY_ID: the agent account's private key (DER hex, or 0x-hex
   * ECDSA). For running without AWS; loadConfig refuses it on mainnet. KMS wins when both are set.
   */
  AGENT_OPERATOR_PRIVATE_KEY: z.string().min(1).optional(),
  /** Testnet only, instead of KMS_LEDGER_KEY_ID: the ledger topic's submit key, same forms as above. */
  AGENT_LEDGER_PRIVATE_KEY: z.string().min(1).optional(),
  AWS_REGION: z.string().default("us-east-1"),
  /** Network the ledger writer submits to. */
  LEDGER_NETWORK: z.enum(["mainnet", "testnet"]).default("mainnet"),
});

export class ConfigError extends Error {
  override name = "ConfigError";
}

export interface AgentConfig {
  archiveDir: string;
  mirrorSources: MirrorSource[];
  logLevel: string;
  databaseUrl: string | undefined;
  agentAccountId: string | undefined;
  ledger: {
    topicId: string | undefined;
    kmsKeyId: string | undefined;
    kmsOperatorKeyId: string | undefined;
    /** Testnet only: AGENT_OPERATOR_PRIVATE_KEY as a signer (the key itself stays in a closure). */
    localOperatorKey: KindedSigner | undefined;
    /** Testnet only: AGENT_LEDGER_PRIVATE_KEY as a signer. */
    localLedgerKey: KindedSigner | undefined;
    awsRegion: string;
    network: "mainnet" | "testnet";
  };
}

/** The workspace root (the directory holding pnpm-workspace.yaml) at or above `from`, else `from`. */
export function findWorkspaceRoot(from: string): string {
  for (let dir = resolve(from); ; dir = dirname(dir)) {
    if (existsSync(join(dir, "pnpm-workspace.yaml"))) return dir;
    if (dirname(dir) === dir) return resolve(from);
  }
}

/**
 * Relative paths (RESTAKER_ARCHIVE_DIR) resolve against the workspace root, not the package directory.
 * Throws if a plain private key (AGENT_*_PRIVATE_KEY) is set while LEDGER_NETWORK is mainnet, or does not
 * parse; the message names the variable, never its value.
 */
export function loadConfig(env: NodeJS.ProcessEnv = process.env, cwd = process.cwd()): AgentConfig {
  const e = EnvSchema.parse(env);
  const localKey = (role: "operator" | "ledger", value: string | undefined): KindedSigner | undefined => {
    if (value === undefined) return undefined;
    if (e.LEDGER_NETWORK !== "testnet")
      throw new ConfigError(
        `${PRIVATE_KEY_ENV[role]} is set but LEDGER_NETWORK is ${e.LEDGER_NETWORK}: ` +
          "plain private keys are testnet only; use KMS on mainnet",
      );
    return parseLocalKey(PRIVATE_KEY_ENV[role], value);
  };
  const localOperatorKey = localKey("operator", e.AGENT_OPERATOR_PRIVATE_KEY);
  const localLedgerKey = localKey("ledger", e.AGENT_LEDGER_PRIVATE_KEY);
  const listed = e.MIRROR_SOURCES ? z.array(SourceSchema).parse(JSON.parse(e.MIRROR_SOURCES)) : [];
  const sources: MirrorSource[] = listed.map((s) => ({
    name: s.name,
    baseUrl: s.baseUrl,
    ...(s.headers ? { headers: s.headers } : {}),
  }));
  if (!sources.some((s) => s.baseUrl === PUBLIC_MAINNET_MIRROR.baseUrl)) sources.push(PUBLIC_MAINNET_MIRROR);
  return {
    archiveDir: resolve(findWorkspaceRoot(cwd), e.RESTAKER_ARCHIVE_DIR),
    mirrorSources: sources,
    logLevel: e.LOG_LEVEL,
    databaseUrl: e.DATABASE_URL,
    agentAccountId: e.AGENT_ACCOUNT_ID,
    ledger: {
      topicId: e.LEDGER_TOPIC_ID,
      kmsKeyId: e.KMS_LEDGER_KEY_ID,
      kmsOperatorKeyId: e.KMS_OPERATOR_KEY_ID,
      localOperatorKey,
      localLedgerKey,
      awsRegion: e.AWS_REGION,
      network: e.LEDGER_NETWORK,
    },
  };
}
