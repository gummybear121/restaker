import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createDb } from "@restaker/db";
import { Mirror, nodeStakeUpdatePath } from "@restaker/hedera";
import {
  periodRoutes,
  startReplayServer,
  type ReplayServer,
} from "../../../packages/hedera/test/replay-server.ts";
import { FileArchive } from "./archive/file-archive.ts";
import {
  captureDay,
  currentSlot,
  type DaemonJobs,
  type JobName,
  LEDGER_CONFIRM_DELAY_MS,
  nextDailyRun,
  nextSlot,
  runDaemon,
  SCHEDULE,
} from "./daemon.ts";
import type { SnapshotSummary } from "./jobs/snapshot.ts";
import { createLogger } from "./log.ts";

describe("nextDailyRun", () => {
  it("schedules 00:00:20 UTC of the next day from mid-afternoon", () => {
    expect(nextDailyRun(new Date("2026-12-05T14:30:00Z"), 20).toISOString()).toBe("2026-12-06T00:00:20.000Z");
  });

  it("schedules today if the offset has not passed yet", () => {
    expect(nextDailyRun(new Date("2026-12-06T00:00:05Z"), 20).toISOString()).toBe("2026-12-06T00:00:20.000Z");
  });

  it("moves to tomorrow exactly at the run time", () => {
    expect(nextDailyRun(new Date("2026-12-06T00:00:20Z"), 20).toISOString()).toBe("2026-12-07T00:00:20.000Z");
  });
});

const EMPTY = '{"transactions":[],"links":{"next":null}}';
let server: ReplayServer;
let routes: Map<string, string>;
let real: string;
let dir: string;
const log = createLogger("silent");

beforeAll(async () => {
  routes = periodRoutes(20792);
  real = routes.get(nodeStakeUpdatePath(20792)) ?? "";
  server = await startReplayServer(routes);
});
afterAll(() => server.close());
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "restaker-daemon-"));
  routes.set(nodeStakeUpdatePath(20792), real);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const deps = () => ({
  mirror: new Mirror([{ name: "replay", baseUrl: server.baseUrl }], {
    retry: { sleep: async () => undefined },
  }),
  archive: new FileArchive(dir),
});

describe("captureDay on replayed mainnet period 20792", () => {
  it("keeps retrying after the 00:05 alert until the mirror catches up", async () => {
    routes.set(nodeStakeUpdatePath(20792), EMPTY);
    let t = Date.parse("2026-12-05T00:00:20Z");
    const sleeps: number[] = [];
    const s = await captureDay(deps(), log, 20792, {
      now: () => new Date(t),
      sleep: async (ms) => {
        t += ms;
        sleeps.push(ms);
        if (t > Date.parse("2026-12-05T00:07:00Z")) routes.set(nodeStakeUpdatePath(20792), real);
      },
    });
    expect(s.period).toBe(20792);
    // 5 s polls from 00:00:20 to the 00:05 deadline (56), then 1-minute retries until the record appears
    expect(sleeps.filter((ms) => ms === 5_000)).toHaveLength(56);
    expect(sleeps.slice(56)).toEqual([60_000, 60_000, 60_000]);
  });
});

describe("runDaemon", () => {
  it("captures today on start when it is missing, then stops at maxDays", async () => {
    const t = Date.parse("2026-12-05T14:30:00Z");
    const seen: number[] = [];
    await runDaemon(deps(), log, {
      now: () => new Date(t),
      sleep: async () => undefined,
      maxDays: 0,
      onSnapshot: (s) => seen.push(s.period),
    });
    expect(seen).toEqual([20792]);
  });

  it("captures today on start even without an onSnapshot callback (as the CLI runs it)", async () => {
    const d = deps();
    await runDaemon(d, log, {
      now: () => new Date("2026-12-05T14:30:00Z"),
      sleep: async () => undefined,
      maxDays: 0,
    });
    expect(d.archive.periods()).toEqual([20792]);
  });

  it("keeps running and keeps the archive when the database copy fails", async () => {
    const conn = createDb("postgres://nobody:none@127.0.0.1:9/none");
    try {
      const d = { ...deps(), db: conn.db };
      await runDaemon(d, log, {
        now: () => new Date("2026-12-05T14:30:00Z"),
        sleep: async () => undefined,
        maxDays: 0,
      });
      expect(d.archive.periods()).toEqual([20792]);
    } finally {
      await conn.close();
    }
  });

  it("publishes the ledger after a capture: a send pass, a minute's wait, then a confirm pass", async () => {
    const events: string[] = [];
    const d = {
      ...deps(),
      ledgerPass: async () => {
        events.push("pass");
        return { problems: [] };
      },
    };
    await runDaemon(d, log, {
      now: () => new Date("2026-12-05T14:30:00Z"),
      sleep: async (ms) => {
        events.push(`sleep ${ms}`);
      },
      maxDays: 0,
    });
    expect(events.slice(0, 3)).toEqual(["pass", `sleep ${LEDGER_CONFIRM_DELAY_MS}`, "pass"]);
  });

  it("keeps running when a ledger pass throws or reports problems", async () => {
    let calls = 0;
    const d = {
      ...deps(),
      ledgerPass: async () => {
        calls += 1;
        if (calls === 1) throw new Error("KMS AccessDeniedException");
        return { problems: [{ msgId: "snapshot:20792", reason: "mismatch" }] };
      },
    };
    await runDaemon(d, log, {
      now: () => new Date("2026-12-05T14:30:00Z"),
      sleep: async () => undefined,
      maxDays: 0,
    });
    expect(calls).toBe(2);
    expect(d.archive.periods()).toEqual([20792]);
  });
});

describe("takeReserve (M1)", () => {
  it("started at 00:10, waits until 00:30 UTC and archives the reading", async () => {
    const d = deps();
    let t = Date.parse("2026-12-05T00:10:00Z");
    await runDaemon(d, log, {
      now: () => new Date(t),
      sleep: async (ms) => {
        t += ms;
      },
      until: new Date("2026-12-05T00:31:00Z"),
    });
    expect(d.archive.manifest(20792).files.map((f) => f.file)).toContain("m1-account-0.0.800.json");
  });

  it("skips the day when started after the 00:30-01:30 window (as on a mid-afternoon restart)", async () => {
    const d = deps();
    await runDaemon(d, log, {
      now: () => new Date("2026-12-05T14:30:00Z"),
      sleep: async () => undefined,
      maxDays: 0,
    });
    expect(d.archive.manifest(20792).files.map((f) => f.file)).not.toContain("m1-account-0.0.800.json");
  });
});

describe("schedule slots", () => {
  const at = (iso: string) => Date.parse(iso);
  const iso = (ms: number | undefined) => (ms === undefined ? undefined : new Date(ms).toISOString());

  it("hourly :10 has no slot today before 00:10, then the latest :10", () => {
    expect(currentSlot({ kind: "hourly", minute: 10 }, at("2026-12-01T00:05:00Z"))).toBeUndefined();
    expect(iso(currentSlot({ kind: "hourly", minute: 10 }, at("2026-12-01T13:09:59Z")))).toBe(
      "2026-12-01T12:10:00.000Z",
    );
  });

  it("first-of-month and Sunday jobs fall due only on those days", () => {
    const pre = { kind: "daily", atS: 50 * 60, monthDay: 1 } as const;
    const crawl = { kind: "daily", atS: 2 * 3600, weekday: 0 } as const;
    expect(currentSlot(pre, at("2026-12-02T12:00:00Z"))).toBeUndefined();
    expect(iso(nextSlot(pre, at("2026-12-01T00:50:00Z")))).toBe("2027-01-01T00:50:00.000Z");
    expect(iso(nextSlot(crawl, at("2026-12-01T12:00:00Z")))).toBe("2026-12-06T02:00:00.000Z");
    expect(iso(currentSlot(crawl, at("2026-12-06T03:00:00Z")))).toBe("2026-12-06T02:00:00.000Z");
  });

  it("cites a Section 4.5 line for every job", () => {
    for (const s of SCHEDULE) expect(s.plan).toMatch(/^4\d\d /);
  });
});

describe("runDaemon schedule (simulated clock, fake jobs)", () => {
  const ALL: JobName[] = SCHEDULE.map((s) => s.job);

  /** Fake runners that record `job@HH:MM:SS` (UTC) in call order; `throwing` jobs always throw. */
  function simulate(start: string, until: string, opts: { failCaptureUntil?: string; throwing?: JobName[] }) {
    let t = Date.parse(start);
    const events: { job: string; at: string }[] = [];
    const hit = (job: string) => events.push({ job, at: new Date(t).toISOString() });
    const jobs: DaemonJobs = Object.fromEntries(
      ALL.map((job) => [
        job,
        async () => {
          hit(job);
          if (opts.throwing?.includes(job)) throw new Error(`${job} exploded`);
          return { ok: true };
        },
      ]),
    );
    const fail = opts.failCaptureUntil ? Date.parse(opts.failCaptureUntil) : 0;
    const run = runDaemon({ ...deps(), jobs }, log, {
      now: () => new Date(t),
      sleep: async (ms) => {
        t += ms;
      },
      until: new Date(until),
      capture: async (period) => {
        hit("capture");
        if (t < fail && t >= Date.parse("2026-12-01T00:00:00Z")) throw new Error("mirror has no period yet");
        return { period } as SnapshotSummary;
      },
    });
    const times = (job: string) => events.filter((e) => e.job === job).map((e) => e.at.slice(0, 19));
    return { run, events, times };
  }

  it("runs a day from 23:58 to 13:00 next day: each job in its slot, in order, despite a throwing job", async () => {
    const { run, events, times } = simulate("2026-11-30T23:58:00Z", "2026-12-01T13:00:00Z", {
      throwing: ["reserveMonitor"],
    });
    const stats = await run;

    // The start pass captures Monday 30 Nov, then catches up on today's latest slot of every job.
    const startPass = events.filter((e) => e.at === "2026-11-30T23:58:00.000Z").map((e) => e.job);
    expect(startPass).toEqual([
      "capture",
      "shadowCheck",
      "reconcile",
      "allowances",
      "nodeEvents",
      "holderAlerts",
      "proposals",
      "m1Reserve",
      "reserveMonitor",
      "pnlDaily",
      "payoutKeeper",
      "health",
    ]);

    // 00:00:20 on the 1st: capture, then the after-snapshot chain in order.
    expect(events.filter((e) => e.at === "2026-12-01T00:00:20.000Z").map((e) => e.job)).toEqual([
      "capture",
      "shadowCheck",
      "nodeEvents",
      "holderAlerts",
      "proposals",
    ]);

    // Hourly at :10: 23:10 caught up at the start, then 00:10 … 12:10.
    expect(times("reconcile")).toHaveLength(14);
    expect(times("reconcile").slice(1)).toEqual(
      Array.from({ length: 13 }, (_, h) => `2026-12-01T${String(h).padStart(2, "0")}:10:00`),
    );
    // node-events: the start catch-up, right after the snapshot, then every :10.
    expect(times("nodeEvents")).toHaveLength(15);
    expect(times("nodeEvents")[1]).toBe("2026-12-01T00:00:20");

    expect(times("m1Reserve")).toEqual(["2026-11-30T23:58:00", "2026-12-01T00:30:00"]);
    expect(times("reserveMonitor")).toEqual(["2026-11-30T23:58:00", "2026-12-01T00:30:00"]);
    expect(times("pnlDaily")).toEqual(["2026-11-30T23:58:00", "2026-12-01T00:45:00"]);
    expect(times("preAssessment")).toEqual(["2026-12-01T00:50:00"]);
    expect(times("assessFees")).toEqual(["2026-12-01T02:00:00"]);
    expect(times("collectFees")).toEqual(["2026-12-01T03:00:00"]);
    expect(times("payoutKeeper")).toEqual(["2026-11-30T23:58:00", "2026-12-01T12:00:00"]);
    expect(times("crawlAccounts")).toEqual([]); // Sundays only
    expect(times("shadowCheck")).toHaveLength(2);
    expect(times("proposals")).toHaveLength(2);
    // every 10 min: the 23:50 slot at the start, then 00:00 … 13:00.
    expect(times("health")).toHaveLength(1 + 13 * 6 + 1);
    expect(times("capture")).toEqual(["2026-11-30T23:58:00", "2026-12-01T00:00:20"]);

    // The throwing job is counted and retried only at its next slot; everything after it still ran.
    expect(stats.reserveMonitor).toEqual({ runs: 2, errors: 2 });
    expect(stats.reconcile).toEqual({ runs: 14, errors: 0 });
    expect(events.at(-1)).toEqual({ job: "health", at: "2026-12-01T13:00:00.000Z" });
  });

  it("holds back snapshot-dependent jobs while the capture fails, and runs them once it succeeds", async () => {
    const { run, times } = simulate("2026-11-30T23:58:00Z", "2026-12-01T13:00:00Z", {
      failCaptureUntil: "2026-12-01T05:34:00Z",
    });
    const stats = await run;
    const onFirst = (job: string) => times(job).filter((x) => x >= "2026-12-01");

    // Capture retried once a minute from 00:00:20 until it succeeds at 05:34:20.
    const captures = onFirst("capture");
    expect(captures[0]).toBe("2026-12-01T00:00:20");
    expect(captures.at(-1)).toBe("2026-12-01T05:34:20");
    expect(captures).toHaveLength(335);
    expect(stats.snapshot.errors).toBe(334);

    // Independent jobs keep their slots.
    expect(times("reconcile")).toHaveLength(14);
    expect(onFirst("health")).toHaveLength(13 * 6 + 1);

    // Nothing that needs today's snapshot ran before it: the missed slots all run at 05:34:20.
    for (const job of ["shadowCheck", "nodeEvents", "proposals", "m1Reserve", "reserveMonitor"]) {
      expect(onFirst(job)[0]).toBe("2026-12-01T05:34:20");
    }
    expect(onFirst("preAssessment")).toEqual(["2026-12-01T05:34:20"]);
    expect(onFirst("assessFees")).toEqual(["2026-12-01T05:34:20"]);
    expect(onFirst("collectFees")).toEqual(["2026-12-01T05:34:20"]);
    // node-events: the 05:10 slot once the snapshot is in, then 06:10 … 12:10.
    expect(onFirst("nodeEvents")).toHaveLength(1 + 7);
    expect(onFirst("payoutKeeper")).toEqual(["2026-12-01T12:00:00"]);
  });

  it("does not collect fees when the assessment failed today", async () => {
    const { run, times } = simulate("2026-12-01T01:59:00Z", "2026-12-01T03:30:00Z", {
      throwing: ["assessFees"],
    });
    await run;
    expect(times("assessFees")).toEqual(["2026-12-01T02:00:00"]);
    expect(times("collectFees")).toEqual([]);
  });
});
