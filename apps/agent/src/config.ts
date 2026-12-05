import { resolve } from "node:path";
import { z } from "zod";
import type { MirrorSource } from "@restaker/hedera";
import { PUBLIC_MAINNET_MIRROR } from "@restaker/hedera";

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
});

export interface AgentConfig {
  archiveDir: string;
  mirrorSources: MirrorSource[];
  logLevel: string;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env, cwd = process.cwd()): AgentConfig {
  const e = EnvSchema.parse(env);
  const listed = e.MIRROR_SOURCES ? z.array(SourceSchema).parse(JSON.parse(e.MIRROR_SOURCES)) : [];
  const sources: MirrorSource[] = listed.map((s) => ({
    name: s.name,
    baseUrl: s.baseUrl,
    ...(s.headers ? { headers: s.headers } : {}),
  }));
  if (!sources.some((s) => s.baseUrl === PUBLIC_MAINNET_MIRROR.baseUrl)) sources.push(PUBLIC_MAINNET_MIRROR);
  return { archiveDir: resolve(cwd, e.RESTAKER_ARCHIVE_DIR), mirrorSources: sources, logLevel: e.LOG_LEVEL };
}
