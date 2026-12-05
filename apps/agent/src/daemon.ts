import { periodOf, periodStartSeconds } from "@restaker/core";
import { defaultSleep, PeriodNotDetectedError } from "@restaker/hedera";
import type { Logger } from "./log.ts";
import type { SnapshotJobDeps, SnapshotSummary } from "./jobs/snapshot.ts";
import { PeriodNotOpenError, runSnapshotJob } from "./jobs/snapshot.ts";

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
    try {
      return await runSnapshotJob(deps, { period, waitUntil: deadline, sleep, now });
    } catch (err) {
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

export async function runDaemon(deps: SnapshotJobDeps, log: Logger, opts: DaemonOptions = {}): Promise<void> {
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

  for (let day = 0; opts.maxDays === undefined || day < opts.maxDays; day++) {
    const at = nextDailyRun(now(), DETECT_OFFSET_S);
    log.info({ next: at.toISOString() }, "sleeping until next period");
    await sleep(Math.max(0, at.getTime() - now().getTime()));
    const period = periodOf(at.getTime() / 1000);
    const summary = await captureDay(deps, log, period, opts);
    log.info({ summary }, "snapshot archived");
    opts.onSnapshot?.(summary);
  }
}
