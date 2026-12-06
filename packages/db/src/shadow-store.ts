import { and, asc, eq, gt, gte, lte } from "drizzle-orm";
import { accountScans, proposals } from "./schema.ts";
import type { Db } from "./store.ts";

/**
 * Read-only queries for the shadow-mode check (build plan Phase 2 test plan: "For each proposal, compare
 * the predicted target rate with the target's actual reward_rate_start ... Count buffer breaches") and
 * for the public segment statistics (Phase 2 task A.4). Nothing here writes.
 */

/** The proposal columns the shadow check compares; any state, executed or not. */
export type ShadowProposalRow = Pick<
  typeof proposals.$inferSelect,
  | "id"
  | "pd"
  | "accountId"
  | "fromNode"
  | "toNode"
  | "stake"
  | "rFrom"
  | "rTo"
  | "gainDay"
  | "forfeit"
  | "algo"
  | "snapshotSha"
  | "state"
>;

/** Every proposal of periods from..to (inclusive), whatever its state, by period then account. */
export async function shadowProposals(db: Db, from: number, to: number): Promise<ShadowProposalRow[]> {
  return db
    .select({
      id: proposals.id,
      pd: proposals.pd,
      accountId: proposals.accountId,
      fromNode: proposals.fromNode,
      toNode: proposals.toNode,
      stake: proposals.stake,
      rFrom: proposals.rFrom,
      rTo: proposals.rTo,
      gainDay: proposals.gainDay,
      forfeit: proposals.forfeit,
      algo: proposals.algo,
      snapshotSha: proposals.snapshotSha,
      state: proposals.state,
    })
    .from(proposals)
    .where(and(gte(proposals.pd, from), lte(proposals.pd, to)))
    .orderBy(asc(proposals.pd), asc(proposals.accountId));
}

/** One stored account of a crawl, without the scan ID. */
export type ScanRowLite = Omit<typeof accountScans.$inferSelect, "scanId">;

/**
 * Pages through one stored scan in account-ID order (keyset on the primary key), so a 100k-account
 * crawl is never held in memory at once.
 */
export async function* scanRowPages(
  db: Db,
  scanId: bigint,
  pageSize = 5_000,
): AsyncGenerator<ScanRowLite[], void, undefined> {
  if (!Number.isInteger(pageSize) || pageSize < 1) throw new RangeError(`bad page size ${pageSize}`);
  let after: string | undefined;
  for (;;) {
    const rows = await db
      .select({
        accountId: accountScans.accountId,
        balance: accountScans.balance,
        stakedNodeId: accountScans.stakedNodeId,
        declineReward: accountScans.declineReward,
        stakePeriodStart: accountScans.stakePeriodStart,
        segment: accountScans.segment,
      })
      .from(accountScans)
      .where(
        after === undefined
          ? eq(accountScans.scanId, scanId)
          : and(eq(accountScans.scanId, scanId), gt(accountScans.accountId, after)),
      )
      .orderBy(asc(accountScans.accountId))
      .limit(pageSize);
    if (rows.length === 0) return;
    yield rows;
    if (rows.length < pageSize) return;
    after = rows[rows.length - 1]?.accountId;
  }
}
