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
  /** Stop after this many daily runs (tests); runs forever when undefined. */
  maxDays?: number;
  onSnapshot?: (s: SnapshotSummary) => void;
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
    const deadline = new Date(
      Math.max(now().getTime(), (periodStartSeconds(period) + ALERT_OFFSET_S) * 1000),
    );
    const started = Date.now();
    try {
      const summary = await withSpan("snapshot", { period }, () =>
        runSnapshotJob(deps, { period, waitUntil: deadline, sleep, now }),
      );
      recordSnapshot({ period, durationMs: Date.now() - started, ok: true });
      return summary;
    } catch (err) {
      recordSnapshot({ period, durationMs: Date.now() - started, ok: false });
      if (periodOf(now().getTime() / 1000) > period) throw err;
      const late = err instanceof PeriodNotDetectedError || err instanceof PeriodNotOpenError;
      log[late ? "fatal" : "error"](
        { period, err: String(err) },
        late ? "ALERT: no new period by 00:05 UTC" : "snapshot failed; retrying",
      );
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

export interface DaemonDeps extends SnapshotJobDeps {
  /** When set, each captured period is copied into Postgres and its ledger message queued. */
  db?: Db;
  /**
   * One ledger-writer pass (confirm submitted, then sign and send pending). Set only when the agent
   * account, ledger topic and KMS key exist; the daemon then publishes after every capture.
   */
  ledgerPass?: () => Promise<{ problems: unknown[] }>;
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

export async function runDaemon(deps: DaemonDeps, log: Logger, opts: DaemonOptions = {}): Promise<void> {
  const sleep = opts.sleep ?? defaultSleep;
  const now = opts.now ?? (() => new Date());

  const today = periodOf(now().getTime() / 1000);
  if (!deps.archive.has(today)) {
    log.info({ period: today }, "today is not archived yet; capturing now");
    // Not `opts.onSnapshot?.(await captureDay(...))`: an optional call skips evaluating its
    // arguments when the callee is undefined, which silently skipped the capture.
    const summary = await captureDay(deps, log, today, opts);
    log.info({ summary }, "snapshot archived");
    opts.onSnapshot?.(summary);
  }
  await syncPeriodToDb(deps, log, today);
  await publishLedger(deps, log, today, sleep);
  await takeReserve(deps, log, today, opts);

  for (let day = 0; opts.maxDays === undefined || day < opts.maxDays; day++) {
    const at = nextDailyRun(now(), DETECT_OFFSET_S);
    log.info({ next: at.toISOString() }, "sleeping until next period");
    await sleep(Math.max(0, at.getTime() - now().getTime()));
    const period = periodOf(at.getTime() / 1000);
    const summary = await captureDay(deps, log, period, opts);
    log.info({ summary }, "snapshot archived");
    opts.onSnapshot?.(summary);
    await syncPeriodToDb(deps, log, period);
    await publishLedger(deps, log, period, sleep);
    await takeReserve(deps, log, period, opts);
  }
}
