import { parseMirrorJson } from "@restaker/core";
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
