import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { accountCrawlPath, balanceFilterRespected } from "./accounts-crawl.ts";

const FX = join(import.meta.dirname, "../../core/test/fixtures/mainnet/pd-20792");
const MIN = 100_000_000_000_000n; // 1M HBAR

describe("V13 (c): balance=false breaks the /accounts balance filter (real mainnet responses)", () => {
  it("without balance=false every returned account is at or above 1M HBAR", () => {
    const r = balanceFilterRespected(readFileSync(join(FX, "accounts-balance-gte-1m.json"), "utf8"), MIN);
    expect(r.respected).toBe(true);
  });

  it("with balance=false the filter is ignored and 0.0.1, 0.0.3 ... come back", () => {
    const r = balanceFilterRespected(
      readFileSync(join(FX, "accounts-balance-gte-1m-balance-false.json"), "utf8"),
      MIN,
    );
    expect(r.respected).toBe(false);
    expect(r.violations).toContain("0.0.1");
  });
});

describe("accountCrawlPath", () => {
  it("never asks for balance=false", () => {
    const p = accountCrawlPath(1_000_000_000_000n);
    expect(p).toBe("/api/v1/accounts?account.balance=gte:1000000000000&limit=100&order=asc");
    expect(p).not.toContain("balance=false");
  });

  it("rejects a non-positive minimum and out-of-range limits", () => {
    expect(() => accountCrawlPath(0n)).toThrow();
    expect(() => accountCrawlPath(1n, 101)).toThrow();
  });
});
