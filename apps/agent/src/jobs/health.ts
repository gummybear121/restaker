import type { NodeEvent, Snapshot } from "@restaker/core";
import {
  checkPublishedRate,
  mirrorTimestampSeconds,
  nodeEventsFromArchive,
  nodeRate,
  periodOf,
  periodStartSeconds,
} from "@restaker/core";
import { formatHbar } from "@restaker/core";
import type { Db } from "@restaker/db";
import { countPendingLedgerMessages } from "@restaker/db";
import type { KmsLike, Mirror } from "@restaker/hedera";
import { fetchAccount, kmsSigner } from "@restaker/hedera";
import { z } from "zod";
import type { FileArchive } from "../archive/file-archive.ts";
import { ALERT_OFFSET_S } from "../daemon.ts";
import { recordAgentBalance, recordOutboxBacklog } from "../telemetry.ts";
import { loadArchivedSnapshot } from "./report.ts";
import { runReserveMonitor } from "./reserve-monitor.ts";

/**
 * Observability baseline (build plan Phase 1 task G; `health` job every 10 min in Section 4.5), extended
 * with the Phase 4 task C on-call alerts. Alerts on: a missed period, archive gaps or corruption, a stale
 * mirror or a high mirror error rate, an outbox backlog, a low agent balance or runway, KMS reachability,
 * formula drift (published R or node rates not what the engine predicts) and node changes. Checks whose
 * inputs do not exist yet (database, agent account, KMS keys, a second archived day) report "skipped".
 *
 * Phase 4 C alerts not here yet:
 * TODO(reserve): 0.0.800 unreserved balance crossing 85M. Build it on packages/core/src/reserve.ts (the
 *   0.0.800 projection, built in parallel; apps/agent/src/jobs/reserve-monitor.ts runs it on the archive).
 * TODO: allowance revoked or below the next fee (needs the fee job), LLM cap hit (needs llm_calls).
 */
export type CheckStatus = "ok" | "alert" | "skipped";

export interface HealthCheck {
  name: string;
  status: CheckStatus;
  detail: string;
}

/** Mirror responses over a recent window, from whoever counts them (telemetry, the Mirror client). */
export interface MirrorErrorCounts {
  /** Requests sent in the window. */
  requests: number;
  /** Of those, responses with a 5xx status. */
  errors5xx: number;
  /** Of those, responses with status 429 (rate limited). */
  rate429: number;
}

export interface HealthDeps {
  mirror: Mirror;
  archive: FileArchive;
  db?: Db;
  agentAccountId?: string;
  /** KMS client and the key IDs to probe (operator, ledger). */
  kms?: { client: KmsLike; keyIds: string[] };
  /**
   * Roles that sign with a testnet env key instead of KMS, e.g. "operator: AGENT_OPERATOR_PRIVATE_KEY
   * (ed25519, testnet only)". Named in the kms check's detail; nothing is probed for them.
   */
  localSigners?: string[];
  /** Mirror for the agent account's network (balance, runway); defaults to `mirror`. */
  agentMirror?: Mirror;
  /** Recent mirror error counter; the mirror-errors check is skipped without it. */
  mirrorErrors?: MirrorErrorCounts;
}

export interface HealthThresholds {
  /** Newest mirror transaction older than this is stale (Section 3.4 failover rule). */
  mirrorLagSeconds: number;
  /** More pending ledger messages than this is a backlog. */
  outboxBacklog: number;
  /** Agent HBAR balance below this, tinybar: a floor whatever the spend. */
  minAgentBalance: bigint;
  /** Agent balance must cover this many days of spend (Phase 4 C). */
  runwayDays: number;
  /** Spend per day is the average over this many finished periods of `costs` (tinybar). */
  spendWindowDays: number;
  /** Fewer mirror requests than this in the window: too few to judge an error rate. */
  mirrorMinRequests: number;
  /** Share of mirror requests answered 5xx above which to alert. */
  mirror5xxRate: number;
  /** Share of mirror requests answered 429 above which to alert. */
  mirror429Rate: number;
}

export const DEFAULT_HEALTH_THRESHOLDS: HealthThresholds = {
  mirrorLagSeconds: 30, // Phase 4 C: "mirror lag over 30 s"
  outboxBacklog: 20,
  minAgentBalance: 50n * 100_000_000n, // 50 HBAR: weeks of HCS messages and payout triggers
  runwayDays: 14,
  spendWindowDays: 7,
  mirrorMinRequests: 20,
  mirror5xxRate: 0.02, // retries and failover absorb the odd 5xx; a steady 2% means a sick provider
  mirror429Rate: 0.05, // a paid plan should almost never rate-limit us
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

/** Raw /network/nodes page texts of an archived period, in page order. */
function archivedNodePages(archive: FileArchive, period: number): string[] {
  return archive
    .manifest(period)
    .files.filter((f) => f.role === "snapshot" && f.file.startsWith("network-nodes-"))
    .map((f) => f.file)
    .sort((a, b) => Number(/\d+/.exec(a)?.[0]) - Number(/\d+/.exec(b)?.[0]))
    .map((f) => archive.readFile(period, f));
}

export interface GoldenCheck {
  nodesChecked: number;
  mismatches: { nodeId: number; predicted: bigint; published: bigint }[];
}

/** Golden node rates: each node's rate in `next` equals nodeRate(R, stake_rewarded in `day`). */
export function goldenNodeRates(day: Snapshot, next: Snapshot): GoldenCheck {
  const mismatches: GoldenCheck["mismatches"] = [];
  let nodesChecked = 0;
  for (const n of day.nodes) {
    const pub = next.nodes.find((x) => x.nodeId === n.nodeId);
    if (!pub) continue;
    nodesChecked += 1;
    const predicted = nodeRate({
      networkRate: next.previousRate,
      stakeRewardStart: n.stakeRewarded,
      maxStake: n.maxStake,
    });
    if (predicted !== pub.rewardRateStart) {
      mismatches.push({ nodeId: n.nodeId, predicted, published: pub.rewardRateStart });
    }
  }
  return { nodesChecked, mismatches };
}

function describeNodeEvents(events: readonly NodeEvent[]): string {
  const ids = (kind: NodeEvent["kind"]) => events.filter((e) => e.kind === kind);
  const parts: string[] = [];
  const deleted = ids("deleted");
  const created = ids("created");
  const updated = ids("updated");
  if (deleted.length) parts.push(`deleted or absent: [${deleted.map((e) => e.nodeId).join(", ")}]`);
  if (created.length) parts.push(`created: [${created.map((e) => e.nodeId).join(", ")}]`);
  if (updated.length) {
    parts.push(`updated: [${updated.map((e) => `${e.nodeId} (${e.fields.join(", ")})`).join(", ")}]`);
  }
  return parts.join("; ");
}

/**
 * Average tinybar spend per finished period over the `windowDays` periods before `today`, from the
 * `costs` table (rows in tinybar with a period). Days without costs count as zero spend.
 */
export async function averageDailySpend(db: Db, today: number, windowDays: number): Promise<bigint> {
  if (!Number.isSafeInteger(today) || !Number.isSafeInteger(windowDays) || windowDays < 1) {
    throw new Error(`bad spend window: today ${today}, ${windowDays} day(s)`);
  }
  // Raw SQL keeps drizzle-orm (a dev dependency here) out of the runtime imports; both values are integers.
  const res = await db.execute<{ total: string }>(
    `select coalesce(sum(amount), 0)::text as total from costs ` +
      `where currency = 'tinybar' and pd between ${today - windowDays} and ${today - 1}`,
  );
  return BigInt(res.rows[0]?.total ?? "0") / BigInt(windowDays);
}

/** Runway verdict: the balance must cover `runwayDays` days at `dailySpend` tinybar a day. */
export function runwayCheck(
  balance: bigint,
  dailySpend: bigint,
  t: Pick<HealthThresholds, "runwayDays" | "spendWindowDays">,
): Omit<HealthCheck, "name"> {
  if (dailySpend <= 0n) {
    return {
      status: "ok",
      detail: `${balance} tinybar; no tinybar spend recorded in the last ${t.spendWindowDays} period(s)`,
    };
  }
  const days = balance / dailySpend;
  return {
    status: balance >= dailySpend * BigInt(t.runwayDays) ? "ok" : "alert",
    detail:
      `${balance} tinybar lasts ${days} day(s) at ${dailySpend} tinybar/day ` +
      `(${t.spendWindowDays}-day average); need ${t.runwayDays}`,
  };
}

const pct = (x: number) => `${(x * 100).toFixed(2)}%`;

export async function runHealth(
  deps: HealthDeps,
  now: Date = new Date(),
  t: HealthThresholds = DEFAULT_HEALTH_THRESHOLDS,
): Promise<HealthCheck[]> {
  const nowS = now.getTime() / 1000;
  const today = periodOf(nowS);

  // Shared by checks: parsed snapshots and the agent account, read at most once per run.
  const snapshots = new Map<number, Snapshot>();
  const snapshotOf = (p: number): Snapshot => {
    let s = snapshots.get(p);
    if (!s) {
      s = loadArchivedSnapshot(deps.archive, p);
      snapshots.set(p, s);
    }
    return s;
  };
  let account: ReturnType<typeof fetchAccount> | undefined;
  const agentAccount = (id: string) => (account ??= fetchAccount(deps.agentMirror ?? deps.mirror, id));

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
    guard("mirror-errors", async () => {
      const m = deps.mirrorErrors;
      if (!m) return { status: "skipped", detail: "no mirror error counter wired" };
      if (m.requests < t.mirrorMinRequests) {
        return {
          status: "ok",
          detail: `${m.requests} request(s): too few to judge (min ${t.mirrorMinRequests})`,
        };
      }
      const r5 = m.errors5xx / m.requests;
      const r429 = m.rate429 / m.requests;
      const ok = r5 <= t.mirror5xxRate && r429 <= t.mirror429Rate;
      return {
        status: ok ? "ok" : "alert",
        detail:
          `${m.requests} request(s): 5xx ${pct(r5)} (limit ${pct(t.mirror5xxRate)}), ` +
          `429 ${pct(r429)} (limit ${pct(t.mirror429Rate)})`,
      };
    }),
    guard("outbox-backlog", async () => {
      if (!deps.db) return { status: "skipped", detail: "no DATABASE_URL" };
      const pending = await countPendingLedgerMessages(deps.db);
      recordOutboxBacklog(pending);
      const detail = `${pending} pending ledger message(s); limit ${t.outboxBacklog}`;
      return { status: pending <= t.outboxBacklog ? "ok" : "alert", detail };
    }),
    guard("kms", async () => {
      const local = deps.localSigners ?? [];
      const envKeys = local.length > 0 ? `; signing with env keys, not KMS: ${local.join(", ")}` : "";
      if (!deps.kms || deps.kms.keyIds.length === 0)
        return { status: "skipped", detail: `no KMS keys configured${envKeys}` };
      const kinds = [];
      for (const id of deps.kms.keyIds) kinds.push(`${id}: ${(await kmsSigner(deps.kms.client, id)).kind}`);
      return { status: "ok", detail: `${kinds.join(", ")}${envKeys}` };
    }),
    guard("agent-balance", async () => {
      if (!deps.agentAccountId) return { status: "skipped", detail: "no agent account yet (needs V11)" };
      const balance = (await agentAccount(deps.agentAccountId)).account.balance.balance;
      recordAgentBalance(balance);
      return {
        status: balance >= t.minAgentBalance ? "ok" : "alert",
        detail: `${deps.agentAccountId}: ${balance} tinybar`,
      };
    }),
    guard("agent-runway", async () => {
      if (!deps.agentAccountId) return { status: "skipped", detail: "no agent account yet (needs V11)" };
      if (!deps.db) return { status: "skipped", detail: "no DATABASE_URL (spend comes from costs)" };
      const [acct, spend] = await Promise.all([
        agentAccount(deps.agentAccountId),
        averageDailySpend(deps.db, today, t.spendWindowDays),
      ]);
      const r = runwayCheck(acct.account.balance.balance, spend, t);
      return { ...r, detail: `${deps.agentAccountId}: ${r.detail}` };
    }),
    guard("formula-drift", async () => {
      const latest = deps.archive.periods().at(-1);
      if (latest === undefined) return { status: "skipped", detail: "no archived period" };
      const problems: string[] = [];
      const notes: string[] = [];
      const rate = checkPublishedRate(snapshotOf(latest));
      const advisory = rate.exact ? "" : " (advisory: reserve below threshold)";
      notes.push(
        `R(${rate.period}) published ${rate.published}, computed ${rate.computedMin}–${rate.computedMax}${advisory}`,
      );
      if (!rate.ok) {
        problems.push(
          `published R(${rate.period}) ${rate.published} is outside the recomputed ` +
            `${rate.computedMin}–${rate.computedMax}${advisory}`,
        );
      }
      if (deps.archive.has(latest - 1)) {
        const g = goldenNodeRates(snapshotOf(latest - 1), snapshotOf(latest));
        notes.push(`golden ${latest - 1}→${latest}: ${g.nodesChecked} node(s)`);
        if (g.mismatches.length > 0) {
          const list = g.mismatches.map(
            (m) => `${m.nodeId} (predicted ${m.predicted}, published ${m.published})`,
          );
          problems.push(`golden node rates ${latest - 1}→${latest} differ: ${list.join(", ")}`);
        }
      } else {
        notes.push(`golden needs period ${latest - 1}`);
      }
      if (problems.length === 0) return { status: "ok", detail: notes.join("; ") };
      return { status: "alert", detail: `${problems.join("; ")}: freeze proposals and re-run V9` };
    }),
    guard("node-events", async () => {
      const latest = deps.archive.periods().at(-1);
      if (latest === undefined) return { status: "skipped", detail: "no archived period" };
      if (!deps.archive.has(latest - 1)) {
        return { status: "skipped", detail: `needs period ${latest - 1} to diff period ${latest}` };
      }
      const events = nodeEventsFromArchive([
        { period: latest - 1, nodePages: archivedNodePages(deps.archive, latest - 1) },
        { period: latest, nodePages: archivedNodePages(deps.archive, latest) },
      ]);
      if (events.length === 0) {
        return {
          status: "ok",
          detail: `period ${latest - 1}→${latest}: no node created, updated, deleted or absent`,
        };
      }
      return { status: "alert", detail: `period ${latest - 1}→${latest}: ${describeNodeEvents(events)}` };
    }),
    guard("reserve-0.0.800", async () => {
      if (deps.archive.periods().length === 0) return { status: "skipped", detail: "no archived periods" };
      const r = runReserveMonitor(deps.archive, { now });
      if (r.alert) return { status: "alert", detail: r.reasons.join("; ") };
      const d = (p: typeof r.projections.base) => p.crossingDate ?? p.status;
      return {
        status: "ok",
        detail: `b = ${r.b}, unreserved ${formatHbar(r.unreserved)} HBAR; 85M on ${d(r.projections.base)} (base) / ${d(r.projections.stress)} (stress)`,
      };
    }),
  ]);
}
