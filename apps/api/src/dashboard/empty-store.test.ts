import { describe, expect, it } from "vitest";
import { emptyDashboardStore } from "./empty-store.ts";

describe("emptyDashboardStore (no database)", () => {
  it("has no client, proposal, moves, fees or alerts, and acknowledges nothing", async () => {
    const s = emptyDashboardStore;
    expect(await s.client("0.0.1234")).toBeUndefined();
    expect(await s.currentProposal("0.0.1234")).toBeUndefined();
    expect(await s.recentExecutions("0.0.1234", { sincePd: 20700, limit: 10 })).toEqual([]);
    expect(await s.feeAssessments("0.0.1234", { sincePd: 20700 })).toEqual([]);
    expect(await s.nextFee("0.0.1234")).toBeUndefined();
    expect(await s.alerts("0.0.1234", { sincePd: 20700, limit: 10 })).toEqual([]);
    expect(await s.acknowledgeAlert("0.0.1234", 1n, new Date())).toBe("not-found");
  });
});
