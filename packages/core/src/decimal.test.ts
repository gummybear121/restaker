import { describe, expect, it } from "vitest";
import { cmp, dec, divideDown, formatDec, mul, ONE, parseDec, sub, truncate } from "./decimal.ts";

describe("formatDec", () => {
  it("prints plain decimals losslessly and round-trips through parseDec", () => {
    for (const s of ["1", "0.88235294", "-2.5", "0.00000001", "1200", "0.9861591692733564"]) {
      expect(formatDec(parseDec(s))).toBe(s);
    }
    expect(formatDec(parseDec("1.2E+3"))).toBe("1200");
    expect(formatDec(parseDec("0.50000"))).toBe("0.5");
    expect(formatDec({ unscaled: 100000000n, scale: 8 })).toBe("1");
  });
});

// Expected values come from Python's decimal module with Context(prec=8, rounding=ROUND_DOWN),
// an implementation independent of this one (script kept in docs/verification/oracles/).
const DIVISIONS: [bigint, bigint, string][] = [
  [1n, 3n, "0.33333333"],
  [2n, 3n, "0.66666666"],
  // maxStakeRewarded / T for the mainnet period that started 2026-12-04
  [650000000000000000n, 896254042100000000n, "0.72524080"],
  // 75M / 85M unreserved
  [7500000000000000n, 8500000000000000n, "0.88235294"],
  [10n, 4n, "2.5"],
  [123456789123n, 1n, "1.2345678E+11"],
  [1n, 7000000000n, "1.4285714E-10"],
];

describe("divideDown (MathContext(8, DOWN))", () => {
  it.each(DIVISIONS)("%s / %s = %s", (p, q, expected) => {
    expect(cmp(divideDown(p, q), parseDec(expected))).toBe(0);
  });

  it("keeps exactly 8 significant digits when truncating", () => {
    expect(divideDown(2n, 3n).unscaled.toString()).toHaveLength(8);
  });

  it("returns 0 for 0", () => {
    expect(truncate(divideDown(0n, 5n))).toBe(0n);
  });

  it("rejects a zero divisor and a negative dividend", () => {
    expect(() => divideDown(1n, 0n)).toThrow(RangeError);
    expect(() => divideDown(-1n, 2n)).toThrow(RangeError);
  });
});

describe("exact arithmetic", () => {
  it("multiplies and subtracts without rounding", () => {
    const r = parseDec("0.88235294");
    // r × (2 − r), exact product (16 decimals), checked with Python decimal at prec=100
    const f = mul(r, sub(dec(2n), r));
    expect(cmp(f, parseDec("0.9861591692733564"))).toBe(0);
  });

  it("truncates toward zero like longValue()", () => {
    expect(truncate(parseDec("5136.75"))).toBe(5136n);
    expect(truncate(parseDec("1.2E+3"))).toBe(1200n);
    expect(truncate(ONE)).toBe(1n);
  });

  it("orders values across scales", () => {
    expect(cmp(parseDec("0.5"), parseDec("0.50000"))).toBe(0);
    expect(cmp(parseDec("0.49999999"), parseDec("0.5"))).toBe(-1);
  });
});
