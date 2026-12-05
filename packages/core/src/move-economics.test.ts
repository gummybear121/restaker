import { describe, expect, it } from "vitest";
import { moveEconomics, moveVerdict, WF_V1_PARAMS } from "./move-economics.ts";

const HBAR = 100_000_000n;
const M = 1_000_000n * HBAR;
const R = 4967n;
// Rates published for 2026-12-04 in the period-20792 snapshot
const RATE = { "0.0.23": 2401n, "0.0.8": 4417n, "0.0.34": 4838n, "0.0.15": 4958n, removed: 0n };

describe("moveEconomics", () => {
  it("1M HBAR off 0.0.23: gains 25.66 HBAR/day, forfeits about 24 HBAR (Section 7.4), breaks even in 1 day", () => {
    const e = moveEconomics(M, RATE["0.0.23"], R);
    expect(e.dailyGain).toBe(2_566_000_000n);
    expect(e.forfeit).toBe(2_401_000_000n);
    expect(e.breakevenDays).toBe(1n);
  });

  it("forfeits nothing off a removed node", () => {
    const e = moveEconomics(M, RATE.removed, R);
    expect(e.forfeit).toBe(0n);
    expect(e.breakevenDays).toBe(0n);
    expect(e.dailyGain).toBe(4_967_000_000n);
  });

  it("counts whole HBAR only", () => {
    expect(moveEconomics(HBAR + HBAR - 1n, 0n, R).dailyGain).toBe(R);
  });

  it("never breaks even without a gain", () => {
    expect(moveEconomics(M, R, R).breakevenDays).toBeUndefined();
  });

  it("forfeits nothing when V8 sets forfeitDays to 0", () => {
    expect(moveEconomics(M, RATE["0.0.23"], R, { ...WF_V1_PARAMS, forfeitDays: 0n }).forfeit).toBe(0n);
  });
});

describe("moveVerdict with wf-v1 starting parameters on 2026-12-04 rates", () => {
  it("moves removed-node and 0.0.23 holders", () => {
    expect(moveVerdict(R, RATE.removed)).toBe("move");
    expect(moveVerdict(R, RATE["0.0.23"])).toBe("move");
  });

  it("does not move 0.0.15 (gap 9 < δ = 2% of R)", () => {
    expect(moveVerdict(R, RATE["0.0.15"])).toBe("below-hysteresis");
  });

  it("does not move 0.0.34 or 0.0.8: a 30-day gain under 5 forfeited days", () => {
    // 0.0.34: 129 × 30 = 3,870 < 5 × 4,838; 0.0.8: 550 × 30 = 16,500 < 5 × 4,417 = 22,085.
    // Note: Section 7.5 still counts 0.0.8 revenue; the G_min rule excludes it until tuned.
    expect(moveVerdict(R, RATE["0.0.34"])).toBe("below-min-gain");
    expect(moveVerdict(R, RATE["0.0.8"])).toBe("below-min-gain");
  });

  it("would move 0.0.8 with H = 45 days", () => {
    expect(moveVerdict(R, RATE["0.0.8"], { ...WF_V1_PARAMS, horizonDays: 45n })).toBe("move");
  });

  it("never moves to an equal or lower rate", () => {
    expect(moveVerdict(R, R)).toBe("no-gain");
  });
});
