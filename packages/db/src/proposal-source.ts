import { and, eq, inArray, ne } from "drizzle-orm";
import type { Db } from "./store.ts";
import { proposals } from "./schema.ts";

/**
 * The proposals table for apps/api's move route (`ProposalSource` / `committedMoves` in
 * apps/api/src/proposals/routes.ts). Read-only.
 */
export type StoredProposal = typeof proposals.$inferSelect;

export async function getProposal(db: Db, id: string): Promise<StoredProposal | undefined> {
  const [row] = await db.select().from(proposals).where(eq(proposals.id, id)).limit(1);
  return row;
}

/** A committed move in the shape of core `StakeMove`. */
export interface CommittedMove {
  /** Source node_id; -1 when the account was not node-staked (absent from any snapshot, like a removed node). */
  from: number;
  to: number;
  stake: bigint;
}

/** Proposal states that hold room on the target for their period: signed (bytes out) or executed. */
export const COMMITTED_STATES = ["signed", "executed"] as const;

/**
 * Restaker's moves already committed for period `pd` (signed or executed), oldest first. `excludeId`
 * leaves out the proposal being built, so a re-request for a signed proposal does not count its own
 * stake against its own target.
 */
export async function committedMoves(
  db: Db,
  pd: number,
  opts: { excludeId?: string } = {},
): Promise<CommittedMove[]> {
  const rows = await db
    .select({ id: proposals.id, from: proposals.fromNode, to: proposals.toNode, stake: proposals.stake })
    .from(proposals)
    .where(
      and(
        eq(proposals.pd, pd),
        inArray(proposals.state, [...COMMITTED_STATES]),
        ...(opts.excludeId === undefined ? [] : [ne(proposals.id, opts.excludeId)]),
      ),
    )
    .orderBy(proposals.expiresAt, proposals.id);
  return rows.map((r) => ({ from: r.from ?? -1, to: r.to, stake: r.stake }));
}

/** `ProposalSource` plus the committed-moves reader, bound to one database. */
export function dbProposalSource(db: Db): {
  get: (id: string) => Promise<StoredProposal | undefined>;
  committedMoves: (pd: number, excludeId?: string) => Promise<CommittedMove[]>;
} {
  return {
    get: (id) => getProposal(db, id),
    committedMoves: (pd, excludeId) => committedMoves(db, pd, excludeId === undefined ? {} : { excludeId }),
  };
}
