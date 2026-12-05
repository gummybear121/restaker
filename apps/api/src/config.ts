import { z } from "zod";
import type { StakeNetwork } from "@restaker/core";
import { StakeNetworkSchema } from "@restaker/core";
import type { MirrorSource } from "@restaker/hedera";
import { publicMirror } from "@restaker/hedera";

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
  API_HOST: z.string().default("127.0.0.1"),
  API_PORT: z.coerce.number().int().min(1).max(65_535).default(3001),
  LOG_LEVEL: z.enum(["trace", "debug", "info", "warn", "error", "fatal"]).default("info"),
});

export interface ApiConfig {
  network: StakeNetwork;
  mirrorSources: MirrorSource[];
  host: string;
  port: number;
  logLevel: string;
}

export function loadApiConfig(env: NodeJS.ProcessEnv = process.env): ApiConfig {
  const e = EnvSchema.parse(env);
  const listed = e.API_MIRROR_SOURCES ? z.array(SourceSchema).parse(JSON.parse(e.API_MIRROR_SOURCES)) : [];
  const sources: MirrorSource[] = listed.map((s) => ({
    name: s.name,
    baseUrl: s.baseUrl,
    ...(s.headers ? { headers: s.headers } : {}),
  }));
  const fallback = publicMirror(e.RESTAKER_NETWORK);
  if (!sources.some((s) => s.baseUrl === fallback.baseUrl)) sources.push(fallback);
  return {
    network: e.RESTAKER_NETWORK,
    mirrorSources: sources,
    host: e.API_HOST,
    port: e.API_PORT,
    logLevel: e.LOG_LEVEL,
  };
}
