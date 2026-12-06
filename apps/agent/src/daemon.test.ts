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
import { captureDay, LEDGER_CONFIRM_DELAY_MS, nextDailyRun, runDaemon } from "./daemon.ts";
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
    const sleeps: number[] = [];
    await runDaemon(d, log, {
      now: () => new Date(t),
      sleep: async (ms) => {
        t += ms;
        sleeps.push(ms);
      },
      maxDays: 0,
    });
    expect(sleeps).toContain(20 * 60_000);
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
