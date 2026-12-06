import { periodOf, periodStartSeconds } from "@restaker/core";
import type { Db } from "@restaker/db";
import { defaultSleep, PeriodNotDetectedError } from "@restaker/hedera";
import { importPeriod } from "./jobs/db-import.ts";
import { queueHcsCost } from "./jobs/ledger-costs.ts";
import { recordSnapshot, withSpan } from "./telemetry.ts";
import type { Logger } from "./log.ts";
import type { SnapshotJobDeps, SnapshotSummary } from "./jobs/snapshot.ts";
import { PeriodNotOpenError, runSnapshotJob } from "./jobs/snapshot.ts";
import type { ReserveReading } from "./jobs/reserve.ts";
import { M1_ACCOUNT_FILE, RESERVE_OFFSET_S, runReserveJob } from "./jobs/reserve.ts";

/** Job schedule offsets from 00:00 UTC (build plan Section 4.5). */
export const DETECT_OFFSET_S = 20;
export const ALERT_OFFSET_S = 5 * 60;
const LATE_RETRY_MS = 60_000;
/**
 * The longest single sleep. macOS timers stop while the machine sleeps, so one long timeout would fire
 * late by the sleep's length; waking every minute re-reads the clock and catches up.
 */
export const MAX_SLEEP_MS = 60_000;

const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;

/** The next time strictly after `now` that is `offsetS` seconds past a UTC midnight. */
export function nextDailyRun(now: Date, offsetS: number): Date {
  const nowS = now.getTime() / 1000;
  let p = periodOf(nowS);
  if (periodStartSeconds(p) + offsetS <= nowS) p += 1;
  return new Date((periodStartSeconds(p) + offsetS) * 1000);
}

export interface DaemonOptions {
  now?: () => Date;
  sleep?: (ms: number) => Promise<void>;
  /**
   * Stop after this many daily captures after the start (tests): 0 runs one pass (capture today if
   * missing, then every job already due) and returns. Runs forever when undefined (and `until` is too).
   */
  maxDays?: number;
  /** Stop after the first pass at or after this time (tests). */
  until?: Date;
  onSnapshot?: (s: SnapshotSummary) => void;
  /** One capture attempt for a period (tests). Defaults to runSnapshotJob, polling until 00:05 UTC. */
  capture?: (period: number) => Promise<SnapshotSummary>;
}

/** One capture attempt: polls for the period until 00:05 UTC (or not at all when later), then throws. */
async function captureOnce(
  deps: SnapshotJobDeps,
  period: number,
  sleep: (ms: number) => Promise<void>,
  now: () => Date,
): Promise<SnapshotSummary> {
  const waitUntil = new Date(Math.max(now().getTime(), (periodStartSeconds(period) + ALERT_OFFSET_S) * 1000));
  const started = Date.now();
  try {
    const summary = await withSpan("snapshot", { period }, () =>
      runSnapshotJob(deps, { period, waitUntil, sleep, now }),
    );
    recordSnapshot({ period, durationMs: Date.now() - started, ok: true });
    return summary;
  } catch (err) {
    recordSnapshot({ period, durationMs: Date.now() - started, ok: false });
    throw err;
  }
}

function logCaptureFailure(log: Logger, period: number, err: unknown): void {
  const late = err instanceof PeriodNotDetectedError || err instanceof PeriodNotOpenError;
  log[late ? "fatal" : "error"](
    { period, err: String(err) },
    late ? "ALERT: no new period by 00:05 UTC" : "snapshot failed; retrying",
  );
}

/**
 * Captures one period, polling until 00:05 and then retrying every minute: snapshot values stay
 * fixed for the whole day, so a late snapshot is still correct ("publish late rather than wrong").
 */
export async function captureDay(
  deps: SnapshotJobDeps,
  log: Logger,
  period: number,
  opts: DaemonOptions = {},
): Promise<SnapshotSummary> {
  const sleep = opts.sleep ?? defaultSleep;
  const now = opts.now ?? (() => new Date());
  for (;;) {
    try {
      return await captureOnce(deps, period, sleep, now);
    } catch (err) {
      if (periodOf(now().getTime() / 1000) > period) throw err;
      logCaptureFailure(log, period, err);
      await sleep(LATE_RETRY_MS);
    }
  }
}

/** M1 readings are taken between 00:30 and 01:30 UTC; outside that window the day is skipped. */
const RESERVE_WINDOW_S = 60 * 60;

/** Waits for 00:30 UTC and takes the M1 reserve reading. Never throws: M1 is a measurement, not a gate. */
export async function takeReserve(
  deps: SnapshotJobDeps,
  log: Logger,
  period: number,
  opts: DaemonOptions = {},
): Promise<ReserveReading | undefined> {
  const sleep = opts.sleep ?? defaultSleep;
  const now = opts.now ?? (() => new Date());
  if (deps.archive.manifest(period).files.some((f) => f.file === M1_ACCOUNT_FILE)) return undefined;
  const opens = (periodStartSeconds(period) + RESERVE_OFFSET_S) * 1000;
  await sleep(Math.max(0, opens - now().getTime()));
  if (now().getTime() > opens + RESERVE_WINDOW_S * 1000) {
    log.warn({ period }, "M1 reserve window (00:30-01:30 UTC) already passed; skipping today");
    return undefined;
  }
  try {
    const r = await runReserveJob(deps, period);
    log.info(
      {
        period,
        balance: r.balance.toString(),
        balanceAt: r.balanceAt,
        unreserved: r.unreserved.toString(),
        reserved: r.reserved.toString(),
        status: r.status,
      },
      "M1 reserve reading archived",
    );
    return r;
  } catch (err) {
    log.error({ period, err: String(err) }, "M1 reserve reading failed");
    return undefined;
  }
}

/** One scheduled job: no arguments, resolves to a summary that the daemon logs. */
export type JobRunner = () => Promise<unknown>;

export type JobName =
  | "shadowCheck"
  | "reconcile"
  | "allowances"
  | "nodeEvents"
  | "holderAlerts"
  | "proposals"
  | "m1Reserve"
  | "reserveMonitor"
  | "pnlDaily"
  | "preAssessment"
  | "assessFees"
  | "collectFees"
  | "crawlAccounts"
  | "payoutKeeper"
  | "health";

/**
 * Per-job runners. A job whose runner is absent is skipped. Each runner reads the real clock itself;
 * the daemon only decides when to call it.
 */
export type DaemonJobs = Partial<Record<JobName, JobRunner>>;

export interface DaemonDeps extends SnapshotJobDeps {
  /** When set, each captured period is copied into Postgres and its ledger message queued. */
  db?: Db;
  /**
   * One ledger-writer pass (confirm submitted, then sign and send pending). Set only when the agent
   * account, ledger topic and KMS key exist; the daemon then publishes after every capture.
   */
  ledgerPass?: () => Promise<{ problems: unknown[] }>;
  /** Scheduled jobs (SCHEDULE). `m1Reserve` defaults to the M1 reading on `mirror` and `archive`. */
  jobs?: DaemonJobs;
}

/** A time a job falls due, in UTC. `daily` may be limited to one day of the month or of the week. */
export type Trigger =
  | { kind: "daily"; atS: number; monthDay?: number; weekday?: number }
  | { kind: "hourly"; minute: number }
  | { kind: "every"; minutes: number };

export interface ScheduledJob {
  job: JobName;
  at: readonly Trigger[];
  /** Runs only once today's snapshot is captured (and copied and published, when configured). */
  afterSnapshot: boolean;
  /** Runs only once this job has succeeded today. */
  after?: JobName;
  /** Why a second run of the same slot (after a restart) is harmless. */
  idempotent: string;
  /** buildplan.md Section 4.5 line. */
  plan: string;
}

/**
 * The daemon's schedule (build plan Section 4.5, buildplan.md lines 464-479). Order is the run order when
 * several jobs fall due in the same pass. The capture itself (`detect-period` → `snapshot`, line 466-467)
 * runs first in every pass from 00:00:20 UTC until it succeeds; the database copy and the ledger publish
 * (queue `cost:hcs`, send, confirm) follow it.
 *
 * Each job runs at most once per slot. A slot is the latest time today the job fell due; a job that
 * missed its slot today (the daemon was down) runs as soon as it can, so a restart re-runs today's
 * latest slot of every job: that relies on the idempotency noted per job.
 */
export const SCHEDULE: readonly ScheduledJob[] = [
  {
    job: "shadowCheck",
    at: [{ kind: "daily", atS: DETECT_OFFSET_S }],
    afterSnapshot: true,
    idempotent: "read-only: scores yesterday's proposals against today's snapshot",
    plan: "467 (self-check, after snapshot)",
  },
  {
    job: "reconcile",
    at: [{ kind: "hourly", minute: 10 }],
    afterSnapshot: false,
    idempotent: "closes each proposal once (state checks; ledger message keyed by event id)",
    plan: "470 (hourly at :10)",
  },
  {
    job: "allowances",
    at: [{ kind: "hourly", minute: 10 }],
    afterSnapshot: false,
    idempotent: "ledger message keyed by the approving tx; re-reads change nothing",
    plan: "470 (reconcile: allowance changes) and Phase 4 C (allowance revoked or below the next fee)",
  },
  {
    job: "nodeEvents",
    at: [
      { kind: "daily", atS: DETECT_OFFSET_S },
      { kind: "hourly", minute: 10 },
    ],
    afterSnapshot: true,
    idempotent: "events and leaving suggestions are stored once (node_events unique keys)",
    plan: "467 (scan, after snapshot) and 470 (hourly at :10)",
  },
  {
    job: "holderAlerts",
    at: [{ kind: "daily", atS: DETECT_OFFSET_S }],
    afterSnapshot: true,
    idempotent: "alerts stored once per (client, kind, period); state never moves back a period",
    plan: "467 (scan-clients and notify, after snapshot; stored for the dashboard, no delivery yet) and 916 (alert affected clients at once)",
  },
  {
    job: "proposals",
    at: [{ kind: "daily", atS: DETECT_OFFSET_S }],
    afterSnapshot: true,
    idempotent: "one proposal per (client, period); the kill switch is checked inside",
    plan: "467 (allocate → explain → publish, after snapshot)",
  },
  {
    job: "m1Reserve",
    at: [{ kind: "daily", atS: RESERVE_OFFSET_S }],
    afterSnapshot: true,
    idempotent: "skips when the period already holds the M1 file; only 00:30-01:30 UTC",
    plan: "468 (00:30, the 0.0.800 balance reading)",
  },
  {
    job: "reserveMonitor",
    at: [{ kind: "daily", atS: RESERVE_OFFSET_S }],
    afterSnapshot: true,
    idempotent: "read-only over the archive",
    plan: "468 (00:30 reserve-monitor)",
  },
  {
    job: "pnlDaily",
    at: [{ kind: "daily", atS: 45 * 60 }],
    afterSnapshot: true,
    idempotent: "outbox id pnl_daily:<pd>; a re-run is a duplicate",
    plan: "469 (00:45 pnl-daily, for the day that just ended)",
  },
  {
    job: "preAssessment",
    at: [{ kind: "daily", atS: 50 * 60, monthDay: 1 }],
    afterSnapshot: true,
    idempotent: "payout keeper: one trigger per account per period",
    plan: "476 (1st of month 00:50)",
  },
  {
    job: "assessFees",
    at: [{ kind: "daily", atS: 2 * 3600, monthDay: 1 }],
    afterSnapshot: true,
    idempotent: "fee engine (not wired yet): must be idempotent per (holder, month)",
    plan: "477 (1st of month 02:00)",
  },
  {
    job: "collectFees",
    at: [{ kind: "daily", atS: 3 * 3600, monthDay: 1 }],
    afterSnapshot: true,
    after: "assessFees",
    idempotent: "fee engine (not wired yet): idempotent per (holder, month) per the plan",
    plan: "478 (1st of month 03:00)",
  },
  {
    job: "crawlAccounts",
    at: [{ kind: "daily", atS: 2 * 3600, weekday: 0 }],
    afterSnapshot: true,
    idempotent: "stores only a whole crawl, as a new scan",
    plan: "479 (Sunday 02:00)",
  },
  {
    job: "payoutKeeper",
    at: [{ kind: "daily", atS: 12 * 3600 }],
    afterSnapshot: true,
    idempotent: "one trigger per account per period (store refuses a second)",
    plan: "475 (daily 12:00)",
  },
  {
    job: "health",
    at: [{ kind: "every", minutes: 10 }],
    afterSnapshot: false,
    idempotent: "read-only",
    plan: "471 (every 10 min)",
  },
];

const dayStartMs = (nowMs: number) => periodStartSeconds(periodOf(nowMs / 1000)) * 1000;

function dayMatches(t: Extract<Trigger, { kind: "daily" }>, dayStart: number): boolean {
  const d = new Date(dayStart);
  return (
    (t.monthDay === undefined || d.getUTCDate() === t.monthDay) &&
    (t.weekday === undefined || d.getUTCDay() === t.weekday)
  );
}

/** The latest time today (UTC) at or before `nowMs` that `t` fell due, if any. */
export function currentSlot(t: Trigger, nowMs: number): number | undefined {
  const start = dayStartMs(nowMs);
  switch (t.kind) {
    case "daily": {
      const at = start + t.atS * 1000;
      return dayMatches(t, start) && at <= nowMs ? at : undefined;
    }
    case "hourly": {
      let at = start + Math.floor((nowMs - start) / HOUR_MS) * HOUR_MS + t.minute * 60_000;
      if (at > nowMs) at -= HOUR_MS;
      return at >= start ? at : undefined;
    }
    case "every": {
      const step = t.minutes * 60_000;
      return start + Math.floor((nowMs - start) / step) * step;
    }
  }
}

/** The first time strictly after `nowMs` that `t` falls due. */
export function nextSlot(t: Trigger, nowMs: number): number {
  const start = dayStartMs(nowMs);
  switch (t.kind) {
    case "daily": {
      for (let d = 0; d <= 62; d++) {
        const day = start + d * DAY_MS;
        if (dayMatches(t, day) && day + t.atS * 1000 > nowMs) return day + t.atS * 1000;
      }
      return start + 63 * DAY_MS;
    }
    case "hourly": {
      let at = start + Math.floor((nowMs - start) / HOUR_MS) * HOUR_MS + t.minute * 60_000;
      while (at <= nowMs) at += HOUR_MS;
      return at;
    }
    case "every": {
      const step = t.minutes * 60_000;
      return Math.min(start + (Math.floor((nowMs - start) / step) + 1) * step, start + DAY_MS);
    }
  }
}

/** Wait between the pass that sends and the pass that confirms, so the mirror has the message. */
export const LEDGER_CONFIRM_DELAY_MS = 60_000;

/**
 * After a capture: queue yesterday's `cost:hcs` batch, then send the outbox and confirm it a minute
 * later. Never throws: the ledger is published from the outbox and a missed pass is caught up on the
 * next day (or by `agent ledger-write`).
 */
export async function publishLedger(
  deps: DaemonDeps,
  log: Logger,
  period: number,
  sleep: (ms: number) => Promise<void>,
): Promise<void> {
  if (deps.db) {
    try {
      const r = await queueHcsCost(deps.db, period - 1, new Date(periodStartSeconds(period) * 1000));
      log[r.result === "conflict" ? "error" : "info"](r, "hcs cost batch");
    } catch (err) {
      log.error({ period: period - 1, err: String(err) }, "hcs cost batch failed");
    }
  }
  if (!deps.ledgerPass) return;
  for (const pass of ["send", "confirm"] as const) {
    if (pass === "confirm") await sleep(LEDGER_CONFIRM_DELAY_MS);
    try {
      const r = await deps.ledgerPass();
      log[r.problems.length > 0 ? "error" : "info"]({ period, pass, ...r }, "ledger writer pass");
    } catch (err) {
      log.error({ period, pass, err: String(err) }, "ledger writer pass failed");
    }
  }
}

/** Copies a captured period into Postgres. Never throws: the file archive stays the source of truth. */
export async function syncPeriodToDb(deps: DaemonDeps, log: Logger, period: number): Promise<void> {
  if (!deps.db) return;
  try {
    const r = await importPeriod(deps.archive, deps.db, period);
    const bad = r.result === "conflict" || r.ledger === "conflict";
    log[bad ? "error" : "info"](
      r,
      bad ? "database copy conflicts with the archive" : "period copied to database",
    );
  } catch (err) {
    log.error({ period, err: String(err) }, "database copy failed; run db-import later");
  }
}

export interface JobStats {
  runs: number;
  errors: number;
}

/** Runs and errors per job since the daemon started; `snapshot` counts capture attempts. */
export type DaemonStats = Record<JobName | "snapshot", JobStats>;

/**
 * The daemon loop. Every pass: capture today (from 00:00:20 UTC, retried every minute until it
 * succeeds), copy it to the database and publish the ledger; then run every job in SCHEDULE that is due,
 * in order. Jobs never stop the loop: a throw is logged and counted. Jobs run one at a time, so a long
 * job delays (but does not skip) the next one. Between passes it sleeps until the next slot, at most a
 * minute at a time.
 */
export async function runDaemon(
  deps: DaemonDeps,
  log: Logger,
  opts: DaemonOptions = {},
): Promise<DaemonStats> {
  const sleep = opts.sleep ?? defaultSleep;
  const now = opts.now ?? (() => new Date());
  const capture = opts.capture ?? ((period: number) => captureOnce(deps, period, sleep, now));
  const jobs: DaemonJobs = {
    m1Reserve: async () => takeReserve(deps, log, periodOf(now().getTime() / 1000), { now, sleep }),
    ...deps.jobs,
  };
  const enabled = SCHEDULE.filter((s) => jobs[s.job] !== undefined);
  log.info(
    {
      jobs: enabled.map((s) => s.job),
      off: SCHEDULE.filter((s) => jobs[s.job] === undefined).map((s) => s.job),
    },
    "daemon schedule",
  );

  const stats = Object.fromEntries(
    [...SCHEDULE.map((s) => s.job), "snapshot" as const].map((j) => [j, { runs: 0, errors: 0 }]),
  ) as DaemonStats;
  const lastRun = new Map<JobName, number>();
  const lastOk = new Map<JobName, number>();
  /** Periods captured (or found archived), copied and published. */
  const done = new Set<number>();
  let retryAt = 0;
  const startPeriod = periodOf(now().getTime() / 1000);
  let newDays = 0;

  const dayChain = async (period: number): Promise<void> => {
    if (!deps.archive.has(period)) {
      if (now().getTime() < retryAt) return;
      stats.snapshot.runs += 1;
      try {
        const summary = await capture(period);
        log.info({ summary }, "snapshot archived");
        opts.onSnapshot?.(summary);
      } catch (err) {
        stats.snapshot.errors += 1;
        logCaptureFailure(log, period, err);
        retryAt = now().getTime() + LATE_RETRY_MS;
        return;
      }
    }
    await syncPeriodToDb(deps, log, period);
    await publishLedger(deps, log, period, sleep);
    done.add(period);
    if (period > startPeriod) newDays += 1;
  };

  const runJob = async (s: ScheduledJob, run: JobRunner, slot: number): Promise<void> => {
    lastRun.set(s.job, slot);
    stats[s.job].runs += 1;
    const slotIso = new Date(slot).toISOString();
    const started = Date.now();
    try {
      const summary = await withSpan(`job.${s.job}`, { slot: slotIso }, run);
      lastOk.set(s.job, slot);
      log.info({ job: s.job, slot: slotIso, ms: Date.now() - started, summary }, `${s.job} done`);
    } catch (err) {
      stats[s.job].errors += 1;
      log.error({ job: s.job, slot: slotIso, ms: Date.now() - started, err: String(err) }, `${s.job} failed`);
    }
  };

  for (;;) {
    const t = now().getTime();
    const today = periodOf(t / 1000);
    if (!done.has(today) && t >= (periodStartSeconds(today) + DETECT_OFFSET_S) * 1000) {
      await dayChain(today);
    }

    for (const s of enabled) {
      const run = jobs[s.job];
      if (!run) continue;
      const nowMs = now().getTime();
      const slots = s.at.map((tr) => currentSlot(tr, nowMs)).filter((x): x is number => x !== undefined);
      if (slots.length === 0) continue;
      const slot = Math.max(...slots);
      if ((lastRun.get(s.job) ?? -Infinity) >= slot) continue;
      if (s.afterSnapshot && !done.has(periodOf(nowMs / 1000))) continue;
      if (s.after && (lastOk.get(s.after) ?? -Infinity) < dayStartMs(nowMs)) continue;
      await runJob(s, run, slot);
    }

    const end = now().getTime();
    if (opts.until && end >= opts.until.getTime()) break;
    if (opts.maxDays !== undefined && newDays >= opts.maxDays) break;

    const endDay = periodOf(end / 1000);
    const captureAt = done.has(endDay)
      ? nextDailyRun(new Date(end), DETECT_OFFSET_S).getTime()
      : Math.max((periodStartSeconds(endDay) + DETECT_OFFSET_S) * 1000, retryAt);
    const wake = Math.min(
      captureAt,
      ...enabled.flatMap((s) => s.at.map((tr) => nextSlot(tr, end))),
      end + MAX_SLEEP_MS,
    );
    log.debug({ next: new Date(wake).toISOString() }, "daemon sleeping");
    await sleep(Math.max(0, wake - end));
  }
  return stats;
}
