import type { Account } from "@restaker/core";
import { AccountSchema, parseMirrorJson } from "@restaker/core";
import { z } from "zod";
import type { Mirror } from "./mirror/failover.ts";

/**
 * Account discovery (build plan Section 3.4): a serial crawl of accounts at or above a balance.
 * `balance=false` must never be used: the mirror then silently ignores `account.balance` and returns
 * every account from 0.0.1 (V13 (c), confirmed on mainnet 2026-12-05).
 */
export function accountCrawlPath(minBalanceTinybar: bigint, limit = 100): string {
  if (minBalanceTinybar <= 0n) throw new RangeError("minimum balance must be positive");
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new RangeError("limit must be 1-100");
  return `/api/v1/accounts?account.balance=gte:${minBalanceTinybar}&limit=${limit}&order=asc`;
}

const PageSchema = z.object({
  accounts: z.array(
    z.object({
      account: z.string(),
      balance: z.object({ balance: z.bigint().nullable() }).nullable(),
    }),
  ),
});

export interface BalanceFilterCheck {
  /** Accounts returned below the requested minimum, or without a balance. */
  violations: string[];
  respected: boolean;
}

/** True when every account in a page is at or above the minimum: the filter was applied. */
export function balanceFilterRespected(pageText: string, minBalanceTinybar: bigint): BalanceFilterCheck {
  const page = PageSchema.parse(parseMirrorJson(pageText));
  const violations = page.accounts
    .filter((a) => {
      const balance = a.balance?.balance;
      return balance === null || balance === undefined || balance < minBalanceTinybar;
    })
    .map((a) => a.account);
  return { violations, respected: violations.length === 0 };
}

/** V13 (c) live check: the crawl path's first page must respect the filter. */
export async function checkCrawlFilter(
  mirror: Mirror,
  minBalanceTinybar: bigint,
): Promise<BalanceFilterCheck> {
  const res = await mirror.get(accountCrawlPath(minBalanceTinybar, 25));
  return balanceFilterRespected(res.text, minBalanceTinybar);
}

const CrawlPageSchema = z.object({
  accounts: z.array(AccountSchema),
  links: z.object({ next: z.string().nullable() }),
});

export class CrawlFilterError extends Error {
  override name = "CrawlFilterError";
}

export interface CrawlOptions {
  /** Accounts per page, 1-100. */
  limit?: number;
  /** Stop after this many pages (a partial crawl); unlimited when omitted. */
  maxPages?: number;
  /**
   * Minimum gap between page requests. The default 100 ms keeps the crawl at or under 10 requests a
   * second, a quarter of the 40 RPS that V13 (b) showed the public mirror sustains without 429s.
   */
  minIntervalMs?: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

export interface CrawlPage {
  /** 1-based page number. */
  page: number;
  accounts: Account[];
  /** True when the mirror reported no further page. */
  last: boolean;
}

/**
 * Serial crawl of every account at or above a balance (build plan Section 3.4, weekly job
 * `crawl-accounts`), one page at a time. Each page is checked against the balance filter before it
 * is used: a page with an account below the minimum stops the crawl with CrawlFilterError, because
 * it means the mirror dropped the filter (the V13 (c) failure). A next link that loses the filter
 * stops it the same way. 429s are retried with backoff by the mirror client.
 */
export async function* crawlAccounts(
  mirror: Mirror,
  minBalanceTinybar: bigint,
  opts: CrawlOptions = {},
): AsyncGenerator<CrawlPage> {
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const now = opts.now ?? Date.now;
  const gap = opts.minIntervalMs ?? 100;
  const filter = `account.balance=gte:${minBalanceTinybar}`;
  let path: string | null = accountCrawlPath(minBalanceTinybar, opts.limit);
  let last = -Infinity;
  for (let page = 1; path !== null; page++) {
    if (opts.maxPages !== undefined && page > opts.maxPages) return;
    if (!path.startsWith("/api/v1/accounts?") || !path.includes(filter) || path.includes("balance=false")) {
      throw new CrawlFilterError(`next link lost the balance filter: ${path}`);
    }
    const wait = last + gap - now();
    if (wait > 0) await sleep(wait);
    last = now();
    const text = (await mirror.get(path)).text;
    const check = balanceFilterRespected(text, minBalanceTinybar);
    if (!check.respected) {
      const sample = check.violations.slice(0, 5).join(", ");
      throw new CrawlFilterError(`page ${page} has accounts below the minimum: ${sample}`);
    }
    const parsed = CrawlPageSchema.parse(parseMirrorJson(text));
    path = parsed.links.next;
    yield { page, accounts: parsed.accounts, last: path === null };
  }
}
