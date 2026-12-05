import { eq, sql } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import { drizzle } from "drizzle-orm/node-postgres";
import pg from "pg";
import { networkSnapshots, nodes, nodeSnapshots, periods } from "./schema.ts";

export type Db = NodePgDatabase;

export function createDb(url: string): { db: Db; close: () => Promise<void> } {
  const pool = new pg.Pool({ connectionString: url, max: 4 });
  return { db: drizzle(pool), close: () => pool.end() };
}

/** One archived period, as plain data (the archive is the source of truth; this is a copy). */
export interface PeriodRecord {
  pd: number;
  /** staking_period.from, mirror "seconds.nanos" text. */
  fromTs: string;
  detectedAt: Date;
  nodestakeupdateTx: string | null;
  /** Archive digest over the snapshot files (anchored on HCS). */
  digest: string;
  stake: {
    /** Raw /network/stake JSON text, stored as jsonb (Postgres keeps big numbers exact). */
    text: string;
    sha256: string;
    R: bigint;
    maxTotalReward: bigint;
    unreserved: bigint;
    b: string;
  };
  nodePages: { page: number; text: string; sha256: string; source: string }[];
  nodes: { nodeId: number; accountId: string; description: string | null }[];
}

export type StoreResult = "inserted" | "unchanged" | "conflict";

/**
 * Stores one period in a single transaction. Write-once like the file archive: a period already
 * stored with the same digest is "unchanged"; a different digest is a "conflict" and nothing is written.
 */
export async function storePeriod(db: Db, r: PeriodRecord): Promise<StoreResult> {
  return db.transaction(async (tx) => {
    const [existing] = await tx
      .select({ digest: networkSnapshots.digest })
      .from(networkSnapshots)
      .where(eq(networkSnapshots.pd, r.pd));
    if (existing) return existing.digest === r.digest ? "unchanged" : "conflict";

    await tx
      .insert(periods)
      .values({
        pd: r.pd,
        fromTs: r.fromTs,
        detectedAt: r.detectedAt,
        nodestakeupdateTx: r.nodestakeupdateTx,
      })
      .onConflictDoNothing();
    await tx.insert(networkSnapshots).values({
      pd: r.pd,
      raw: sql`${r.stake.text}::jsonb`,
      sha256: r.stake.sha256,
      R: r.stake.R,
      maxTotalReward: r.stake.maxTotalReward,
      unreserved: r.stake.unreserved,
      b: r.stake.b,
      digest: r.digest,
    });
    if (r.nodePages.length > 0) {
      await tx.insert(nodeSnapshots).values(
        r.nodePages.map((p) => ({
          pd: r.pd,
          page: p.page,
          raw: sql`${p.text}::jsonb`,
          sha256: p.sha256,
          source: p.source,
        })),
      );
    }
    for (const n of r.nodes) {
      await tx
        .insert(nodes)
        .values({
          nodeId: n.nodeId,
          nodeAccountId: n.accountId,
          description: n.description,
          firstSeenPd: r.pd,
          lastSeenPd: r.pd,
        })
        .onConflictDoUpdate({
          target: nodes.nodeId,
          set: {
            firstSeenPd: sql`least(${nodes.firstSeenPd}, excluded.first_seen_pd)`,
            lastSeenPd: sql`greatest(${nodes.lastSeenPd}, excluded.last_seen_pd)`,
            nodeAccountId: sql`case when excluded.last_seen_pd >= ${nodes.lastSeenPd} then excluded.node_account_id else ${nodes.nodeAccountId} end`,
            description: sql`case when excluded.last_seen_pd >= ${nodes.lastSeenPd} then excluded.description else ${nodes.description} end`,
          },
        });
    }
    return "inserted";
  });
}
