import { describe, expect, it } from "vitest";
import { assessFee, DEFAULT_FEE_TERMS, type FeePeriod } from "./fee.ts";

const HBAR = 100_000_000n;
const terms = { ...DEFAULT_FEE_TERMS, firstPeriod: 20793 };
const days = (n: number, f: (p: number) => Omit<FeePeriod, "period">): FeePeriod[] =>
  Array.from({ length: n }, (_, i) => ({ period: 20793 + i, ...f(20793 + i) }));

describe("assessFee", () => {
  it("1M HBAR off a removed node for 30 days at R = 4967: fee ≈ 223.5 HBAR (Section 7.4: $10.11/month)", () => {
    const a = assessFee(
      days(30, () => ({ stakeHbar: 1_000_000n, rateNew: 4967n, rateOld: 0n })),
      terms,
    );
    expect(a.extra).toBe(1_000_000n * 4967n * 30n); // 1,490.1 HBAR
    expect(a.fee).toBe(22_351_500_000n); // 223.515 HBAR
    expect(a.periodFrom).toBe(20793);
    expect(a.periodTo).toBe(20822);
  });

  it("nets the forfeited switch day on the first assessment (1M off 0.0.23 forfeits 24.01 HBAR)", () => {
    const lines = days(30, () => ({ stakeHbar: 1_000_000n, rateNew: 4967n, rateOld: 2401n }));
    const a = assessFee(lines, terms, 2_401_000_000n);
    expect(a.extra).toBe(1_000_000n * 2566n * 30n);
    expect(a.basis).toBe(a.extra - 2_401_000_000n);
    expect(a.fee).toBe((a.basis * 1500n) / 10_000n);
  });

  it("falls to 0 when the gap closes (the 0.0.23 cluster leaves)", () => {
    const a = assessFee(
      days(30, () => ({ stakeHbar: 1_000_000n, rateNew: 4967n, rateOld: 4967n })),
      terms,
    );
    expect(a.fee).toBe(0n);
  });

  it("never charges a negative basis", () => {
    const a = assessFee(
      days(5, () => ({ stakeHbar: 1_000n, rateNew: 4000n, rateOld: 4967n })),
      terms,
    );
    expect(a.extra).toBeLessThan(0n);
    expect(a.basis).toBe(0n);
    expect(a.fee).toBe(0n);
  });

  it("charges only periods inside the 12-month horizon, and never the switch day", () => {
    const lines: FeePeriod[] = [
      { period: 20792, stakeHbar: 1n, rateNew: 4967n, rateOld: 0n }, // switch day D
      { period: 20793, stakeHbar: 1n, rateNew: 4967n, rateOld: 0n },
      { period: 20793 + 365, stakeHbar: 1n, rateNew: 4967n, rateOld: 0n },
    ];
    const a = assessFee(lines, terms);
    expect(a.excluded).toEqual([20792, 21158]);
    expect(a.extra).toBe(4967n);
  });

  it("rounds the fee down in the holder's favour", () => {
    const a = assessFee([{ period: 20793, stakeHbar: 1n, rateNew: 7n, rateOld: 0n }], terms);
    expect(a.fee).toBe(1n); // 7 × 0.15 = 1.05
    expect(a.fee * HBAR).toBeLessThan(2n * HBAR);
  });

  it("rejects duplicate periods and an empty history", () => {
    const line = { period: 20793, stakeHbar: 1n, rateNew: 1n, rateOld: 0n };
    expect(() => assessFee([line, line], terms)).toThrow(/twice/);
    expect(() => assessFee([], terms)).toThrow();
  });
});
