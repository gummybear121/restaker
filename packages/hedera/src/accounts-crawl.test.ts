import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { periodRoutes, startReplayServer, type ReplayServer } from "../test/replay-server.ts";
import type { CrawlPage } from "./accounts-crawl.ts";
import {
  accountCrawlPath,
  balanceFilterRespected,
  crawlAccounts,
  CrawlFilterError,
} from "./accounts-crawl.ts";
import { Mirror } from "./mirror/failover.ts";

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

describe("crawlAccounts (two real mainnet pages of accounts ≥10k HBAR, replayed)", () => {
  const TEN_K = 1_000_000_000_000n;
  const P1 = "/api/v1/accounts?account.balance=gte:1000000000000&limit=5&order=asc";
  const P2 = `${P1}&account.id=gt:0.0.7`;
  const page = (n: number) => readFileSync(join(FX, `crawl-10k-page${n}.json`), "utf8");
  let server: ReplayServer;
  beforeAll(async () => {
    server = await startReplayServer(periodRoutes(20792));
  });
  afterAll(() => server.close());
  const mirror = (s = server) =>
    new Mirror([{ name: "replay", baseUrl: s.baseUrl }], { retry: { sleep: async () => undefined } });
  const collect = async (it: AsyncIterable<CrawlPage>) => {
    const out: CrawlPage[] = [];
    for await (const p of it) out.push(p);
    return out;
  };

  it("follows links.next page by page, paced, and stops at maxPages", async () => {
    let clock = 1_000;
    const slept: number[] = [];
    const opts = {
      limit: 5,
      maxPages: 2,
      now: () => clock,
      sleep: async (ms: number) => {
        slept.push(ms);
        clock += ms;
      },
    };
    server.log.length = 0;
    const pages = await collect(crawlAccounts(mirror(), TEN_K, opts));
    expect(server.log).toEqual([P1, P2]);
    expect(pages.map((p) => [p.page, p.accounts.length, p.last])).toEqual([
      [1, 5, false],
      [2, 5, false],
    ]);
    expect(pages[0]?.accounts[0]).toMatchObject({ account: "0.0.2", staked_node_id: null });
    expect(pages[1]?.accounts.at(-1)?.balance.balance).toBe(3_796_061_261_324n);
    expect(slept).toEqual([100]); // one gap, between the two requests
  });

  it("ends on the page whose next link is null", async () => {
    const lastPage = page(2).replace(/"next":\s*"[^"]*"/, '"next":null');
    const s = await startReplayServer(
      new Map([
        [P1, page(1)],
        [P2, lastPage],
      ]),
    );
    try {
      const pages = await collect(crawlAccounts(mirror(s), TEN_K, { limit: 5, minIntervalMs: 0 }));
      expect(pages.map((p) => p.last)).toEqual([false, true]);
    } finally {
      await s.close();
    }
  });

  it("retries a 429 through the mirror client and carries on", async () => {
    server.log.length = 0;
    server.fail(P1, { status: 429 });
    const pages = await collect(crawlAccounts(mirror(), TEN_K, { limit: 5, maxPages: 1, minIntervalMs: 0 }));
    expect(server.log).toEqual([P1, P1]);
    expect(pages).toHaveLength(1);
  });

  it("stops when a page ignores the balance filter (the V13 (c) failure)", async () => {
    const s = await startReplayServer(
      new Map([[P1, readFileSync(join(FX, "accounts-balance-gte-1m-balance-false.json"), "utf8")]]),
    );
    try {
      await expect(collect(crawlAccounts(mirror(s), TEN_K, { limit: 5 }))).rejects.toThrow(CrawlFilterError);
    } finally {
      await s.close();
    }
  });

  it("stops when a next link loses the filter", async () => {
    const bad = page(1).replace(/"next":\s*"[^"]*"/, '"next":"/api/v1/accounts?limit=5&account.id=gt:0.0.7"');
    const s = await startReplayServer(new Map([[P1, bad]]));
    try {
      await expect(collect(crawlAccounts(mirror(s), TEN_K, { limit: 5, minIntervalMs: 0 }))).rejects.toThrow(
        /lost the balance filter/,
      );
      expect(s.log).toEqual([P1]);
    } finally {
      await s.close();
    }
  });
});
