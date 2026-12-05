import { describe, expect, it } from "vitest";
import { ACCOUNT_ID, apr, hbar, percentBps } from "./format.ts";

describe("display formatting (bigint only)", () => {
  it("whole HBAR, rounded down, grouped", () => {
    // 0.0.10223690's loss per year on 2026-12-05, from the API.
    expect(hbar("1948712696310")).toBe("19,487");
    expect(hbar("99999999")).toBe("0");
    expect(hbar("-150000000")).toBe("-1");
    expect(hbar("79382256905132235")).toBe("793,822,569");
  });

  it("rates as APR", () => {
    expect(apr("4967")).toBe("1.81%");
    expect(apr("6849")).toBe("2.49%");
    expect(apr("0")).toBe("0.00%");
  });

  it("basis points", () => {
    expect(percentBps("10084")).toBe("100.84%");
    expect(percentBps(5n)).toBe("0.05%");
  });

  it("accepts only canonical mainnet account IDs", () => {
    expect(ACCOUNT_ID.test("0.0.10223690")).toBe(true);
    for (const bad of ["10223690", "0.0.0", "0.0.01", "1.0.5", "0.0.1 "])
      expect(ACCOUNT_ID.test(bad)).toBe(false);
  });
});
