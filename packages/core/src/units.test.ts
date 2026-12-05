import { describe, expect, it } from "vitest";
import {
  formatHbar,
  hbarToTinybar,
  mirrorTimestampSeconds,
  periodDate,
  periodOf,
  periodStartSeconds,
  wholeHbar,
} from "./units.ts";

describe("wholeHbar", () => {
  it("truncates to whole HBAR like the consensus node (2.5 HBAR earns as 2)", () => {
    expect(wholeHbar(250_000_000n)).toBe(2n);
    expect(wholeHbar(99_999_999n)).toBe(0n);
    expect(wholeHbar(0n)).toBe(0n);
  });

  it("rejects negative stake", () => {
    expect(() => wholeHbar(-1n)).toThrow(RangeError);
  });

  it("round-trips whole HBAR", () => {
    expect(wholeHbar(hbarToTinybar(450_000_000n))).toBe(450_000_000n);
  });
});

describe("formatHbar", () => {
  it("prints exact 8-decimal strings", () => {
    expect(formatHbar(123_456_789n)).toBe("1.23456789");
    expect(formatHbar(1n)).toBe("0.00000001");
    expect(formatHbar(-100_000_000n)).toBe("-1.00000000");
  });
});

describe("periods", () => {
  // staking_period.from of the 2026-12-05 mainnet snapshot
  const dec5 = mirrorTimestampSeconds("1796428800.000000000");

  it("maps 2026-12-05 00:00 UTC to period 20792 (build plan Section 4.3)", () => {
    expect(periodOf(dec5)).toBe(20792);
    expect(periodDate(20792)).toBe("2026-12-05");
    expect(periodStartSeconds(20792)).toBe(dec5);
  });

  it("keeps the last second of a day in that day", () => {
    expect(periodOf(dec5 + 86_399)).toBe(20792);
    expect(periodOf(dec5 + 86_400)).toBe(20793);
  });

  it("rejects malformed mirror timestamps", () => {
    expect(() => mirrorTimestampSeconds("1796428800")).toThrow();
    expect(() => mirrorTimestampSeconds("abc.000000000")).toThrow();
  });
});
