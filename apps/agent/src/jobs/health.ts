import { mirrorTimestampSeconds, periodOf, periodStartSeconds } from "@restaker/core";
import type { Db } from "@restaker/db";
import { countPendingLedgerMessages } from "@restaker/db";
import type { KmsLike, Mirror } from "@restaker/hedera";
import { fetchAccount, kmsSigner } from "@restaker/hedera";
import { z } from "zod";
import type { FileArchive } from "../archive/file-archive.ts";
import { ALERT_OFFSET_S } from "../daemon.ts";
import { recordAgentBalance, recordOutboxBacklog } from "../telemetry.ts";

/**
 * Observability baseline (build plan Phase 1 task G; `health` job every 10 min in Section 4.5).
 * Alerts on: a missed period, archive gaps or corruption, a stale mirror, an outbox backlog, and a low
 * agent balance, and KMS reachability. Checks whose inputs do not exist yet (database, agent account,
 * KMS keys) report "skipped".
 */
export type CheckStatus = "ok" | "alert" | "skipped";

export interface HealthCheck {
  name: string;
  status: CheckStatus;
  detail: string;
}

export interface HealthDeps {
  mirror: Mirror;
  archive: FileArchive;
  db?: Db;
  agentAccountId?: string;
  /** KMS client and the key IDs to probe (operator, ledger). */
  kms?: { client: KmsLike; keyIds: string[] };
}

export interface HealthThresholds {
  /** Newest mirror transaction older than this is stale (Section 3.4 failover rule). */
  mirrorLagSeconds: number;
  /** More pending ledger messages than this is a backlog. */
  outboxBacklog: number;
  /** Agent HBAR balance below this, tinybar. */
  minAgentBalance: bigint;
}

export const DEFAULT_HEALTH_THRESHOLDS: HealthThresholds = {
  mirrorLagSeconds: 60,
  outboxBacklog: 20,
  minAgentBalance: 50n * 100_000_000n, // 50 HBAR: weeks of HCS messages and payout triggers
};

export const LATEST_TX_PATH = "/api/v1/transactions?limit=1&order=desc";

const LatestSchema = z.object({ transactions: z.array(z.object({ consensus_timestamp: z.string() })) });

async function guard(name: string, f: () => Promise<Omit<HealthCheck, "name">>): Promise<HealthCheck> {
  try {
    return { name, ...(await f()) };
  } catch (err) {
    return { name, status: "alert", detail: `check failed: ${String(err)}` };
  }
}

export async function runHealth(
  deps: HealthDeps,
  now: Date = new Date(),
  t: HealthThresholds = DEFAULT_HEALTH_THRESHOLDS,
): Promise<HealthCheck[]> {
  const nowS = now.getTime() / 1000;
  const today = periodOf(nowS);
  return Promise.all([
    guard("period-captured", async () => {
      if (deps.archive.has(today)) return { status: "ok", detail: `period ${today} archived` };
      if (nowS < periodStartSeconds(today) + ALERT_OFFSET_S) {
        return { status: "ok", detail: `period ${today} not archived yet (before 00:05 UTC)` };
      }
      return { status: "alert", detail: `period ${today} is not archived after 00:05 UTC` };
    }),
    guard("archive-integrity", async () => {
      const gaps = deps.archive.gaps();
      const corrupt = deps.archive.periods().filter((p) => deps.archive.verify(p).length > 0);
      if (gaps.length === 0 && corrupt.length === 0) {
        return {
          status: "ok",
          detail: `${deps.archive.periods().length} period(s), no gaps, hashes verified`,
        };
      }
      return { status: "alert", detail: `gaps: [${gaps.join(", ")}], corrupt: [${corrupt.join(", ")}]` };
    }),
    guard("mirror-lag", async () => {
      const res = await deps.mirror.get(LATEST_TX_PATH);
      const latest = LatestSchema.parse(JSON.parse(res.text)).transactions[0];
      if (!latest) return { status: "alert", detail: `${res.source}: no transactions returned` };
      const lag = nowS - mirrorTimestampSeconds(latest.consensus_timestamp);
      const detail = `${res.source}: newest transaction ${lag.toFixed(1)} s old`;
      return { status: lag <= t.mirrorLagSeconds ? "ok" : "alert", detail };
    }),
    guard("outbox-backlog", async () => {
      if (!deps.db) return { status: "skipped", detail: "no DATABASE_URL" };
      const pending = await countPendingLedgerMessages(deps.db);
      recordOutboxBacklog(pending);
      const detail = `${pending} pending ledger message(s); limit ${t.outboxBacklog}`;
      return { status: pending <= t.outboxBacklog ? "ok" : "alert", detail };
    }),
    guard("kms", async () => {
      if (!deps.kms || deps.kms.keyIds.length === 0)
        return { status: "skipped", detail: "no KMS keys configured" };
      const kinds = [];
      for (const id of deps.kms.keyIds) kinds.push(`${id}: ${(await kmsSigner(deps.kms.client, id)).kind}`);
      return { status: "ok", detail: kinds.join(", ") };
    }),
    guard("agent-balance", async () => {
      if (!deps.agentAccountId) return { status: "skipped", detail: "no agent account yet (needs V11)" };
      const { account } = await fetchAccount(deps.mirror, deps.agentAccountId);
      recordAgentBalance(account.balance.balance);
      const ok = account.balance.balance >= t.minAgentBalance;
      return {
        status: ok ? "ok" : "alert",
        detail: `${deps.agentAccountId}: ${account.balance.balance} tinybar`,
      };
    }),
  ]);
}
