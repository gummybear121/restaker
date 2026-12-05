import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { periodRoutes, startReplayServer, type ReplayServer } from "../test/replay-server.ts";
import { Mirror } from "./mirror/failover.ts";
import {
  findPeriodRecord,
  nodeStakeUpdatePath,
  PeriodNotDetectedError,
  waitForPeriod,
} from "./period-detector.ts";

// The mirror's answer before it has ingested a record: an empty page.
const EMPTY = '{"transactions":[],"links":{"next":null}}';

let server: ReplayServer;
const routes = periodRoutes(20792);
const real20792 = routes.get(nodeStakeUpdatePath(20792)) ?? "";
beforeAll(async () => {
  routes.set(nodeStakeUpdatePath(20793), EMPTY);
  server = await startReplayServer(routes);
});
afterAll(() => server.close());

const mirror = () => new Mirror([{ name: "replay", baseUrl: server.baseUrl }]);

describe("findPeriodRecord", () => {
  it("finds the real record that opened 2026-12-05, 0.095 s after midnight", async () => {
    expect(real20792).not.toBe("");
    const rec = await findPeriodRecord(mirror(), 20792);
    expect(rec?.consensusTimestamp).toBe("1796428800.095096768");
    expect(rec?.transactionId).toBe("0.0.194305-1796428799-010295687");
  });

  it("returns undefined before the mirror has the record", async () => {
    expect(await findPeriodRecord(mirror(), 20793)).toBeUndefined();
  });
});

describe("waitForPeriod", () => {
  it("polls every 5 s until the record appears", async () => {
    routes.set(nodeStakeUpdatePath(20792), EMPTY);
    const sleeps: number[] = [];
    const rec = await waitForPeriod(mirror(), 20792, {
      deadline: new Date(Date.now() + 60_000),
      sleep: async (ms) => {
        sleeps.push(ms);
        if (sleeps.length === 2) routes.set(nodeStakeUpdatePath(20792), real20792);
      },
    });
    expect(sleeps).toEqual([5000, 5000]);
    expect(rec.period).toBe(20792);
  });

  it("gives up at the deadline so the 00:05 alert fires", async () => {
    let t = Date.parse("2026-12-06T00:04:50Z");
    await expect(
      waitForPeriod(mirror(), 20793, {
        deadline: new Date("2026-12-06T00:05:00Z"),
        now: () => new Date(t),
        sleep: async (ms) => {
          t += ms;
        },
      }),
    ).rejects.toBeInstanceOf(PeriodNotDetectedError);
  });

  it("builds a query bounded to the period's UTC day", () => {
    expect(nodeStakeUpdatePath(20792)).toBe(
      "/api/v1/transactions?transactiontype=NODESTAKEUPDATE&timestamp=gte:1796428800&timestamp=lt:1796515200&limit=1&order=asc",
    );
  });
});
