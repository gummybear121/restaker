import { z } from "zod";
import type { StakeNetwork } from "@restaker/core";
import { StakeNetworkSchema } from "@restaker/core";
import type { MirrorSource } from "@restaker/hedera";
import { publicMirror } from "@restaker/hedera";
import { sessionSecretFromEnv } from "./auth/session.ts";
import type { HardeningEnv } from "./hardening/env.ts";
import { hardeningEnv } from "./hardening/env.ts";

const SourceSchema = z.object({
  name: z.string().min(1),
  baseUrl: z.url(),
  headers: z.record(z.string(), z.string()).optional(),
});

const EnvSchema = z.object({
  /** The network moves are built for. Testnet until the V1/V12 wallet runs pass. */
  RESTAKER_NETWORK: StakeNetworkSchema.default("testnet"),
  /**
   * Ordered mirror sources for RESTAKER_NETWORK as JSON, primary first. Separate from the agent's
   * MIRROR_SOURCES (mainnet) so a mainnet source never serves a testnet API. The network's public
   * mirror is appended if not listed.
   */
  API_MIRROR_SOURCES: z.string().optional(),
  /** Mainnet mirror sources for the read-only checker, same JSON form. The public mainnet mirror is appended. */
  CHECK_MIRROR_SOURCES: z.string().optional(),
  /** HMAC key for wallet sign-in sessions (>= 32 bytes). Unset: the /v1/auth routes are off. */
  API_SESSION_SECRET: z.string().optional(),
  /** Host name shown in the sign-in challenge text. */
  API_AUTH_DOMAIN: z.string().default("localhost"),
  /** Postgres for stored proposals (the agent's DATABASE_URL). Unset: the /v1/proposals routes are off. */
  DATABASE_URL: z.string().optional(),
  API_HOST: z.string().default("127.0.0.1"),
  API_PORT: z.coerce.number().int().min(1).max(65_535).default(3001),
  LOG_LEVEL: z.enum(["trace", "debug", "info", "warn", "error", "fatal"]).default("info"),
});

export interface ApiConfig {
  network: StakeNetwork;
  mirrorSources: MirrorSource[];
  checkMirrorSources: MirrorSource[];
  /** Present only when API_SESSION_SECRET is set. */
  auth: { domain: string; sessionSecret: Uint8Array } | undefined;
  /** Present only when DATABASE_URL is set. */
  databaseUrl: string | undefined;
  /** Rate limits, mirror budget, cache TTL, proxy trust and timeouts (API_RATE_LIMITS etc.). */
  hardening: HardeningEnv;
  host: string;
  port: number;
  logLevel: string;
}

/** Ordered sources from JSON, with the network's public mirror appended if not listed. */
function sourcesFor(json: string | undefined, network: StakeNetwork): MirrorSource[] {
  const listed = json ? z.array(SourceSchema).parse(JSON.parse(json)) : [];
  const sources: MirrorSource[] = listed.map((s) => ({
    name: s.name,
    baseUrl: s.baseUrl,
    ...(s.headers ? { headers: s.headers } : {}),
  }));
  const fallback = publicMirror(network);
  if (!sources.some((s) => s.baseUrl === fallback.baseUrl)) sources.push(fallback);
  return sources;
}

export function loadApiConfig(env: NodeJS.ProcessEnv = process.env): ApiConfig {
  const e = EnvSchema.parse(env);
  return {
    network: e.RESTAKER_NETWORK,
    mirrorSources: sourcesFor(e.API_MIRROR_SOURCES, e.RESTAKER_NETWORK),
    checkMirrorSources: sourcesFor(e.CHECK_MIRROR_SOURCES, "mainnet"),
    auth: e.API_SESSION_SECRET
      ? { domain: e.API_AUTH_DOMAIN, sessionSecret: sessionSecretFromEnv(env) }
      : undefined,
    databaseUrl: e.DATABASE_URL,
    hardening: hardeningEnv(env),
    host: e.API_HOST,
    port: e.API_PORT,
    logLevel: e.LOG_LEVEL,
  };
}
