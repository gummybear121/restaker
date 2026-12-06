import { inArray } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { migrateDatabase } from "../src/migrate.ts";
import { committedMoves, dbProposalSource, getProposal } from "../src/proposal-source.ts";
import { clients, proposals } from "../src/schema.ts";
import { createDb } from "../src/store.ts";

const ownerUrl = process.env["TEST_MIGRATION_DATABASE_URL"];
const appUrl = process.env["TEST_DATABASE_URL"];
// Account IDs no real client has; this file only touches these.
const A = "0.0.999200001";
const B = "0.0.999200002";
const C = "0.0.999200003";
const D = "0.0.999200004";
const ACCOUNTS = [A, B, C, D];
const PD = 99_200;

type Row = typeof proposals.$inferInsert;
const row = (id: string, accountId: string, extra: Partial<Row> = {}): Row => ({
  id: `test-psrc-${id}`,
  pd: PD,
  accountId,
  fromNode: 27,
  toNode: 3,
  stake: 9_007_199_254_740_993n,
  rFrom: 0n,
  rTo: 4967n,
  gainDay: 447_000n,
  forfeit: 0n,
  algo: "wf-v1",
  snapshotSha: "b".repeat(64),
  expiresAt: new Date((PD * 86_400 + 23 * 3600 + 45 * 60) * 1000),
  ...extra,
});

describe.skipIf(!ownerUrl || !appUrl)("proposal source for the move route (live database)", () => {
  let conn: ReturnType<typeof createDb>;
  const clean = async () => {
    await conn.db.delete(proposals).where(inArray(proposals.accountId, ACCOUNTS));
    await conn.db.delete(clients).where(inArray(clients.accountId, ACCOUNTS));
  };

  beforeAll(async () => {
    await migrateDatabase(ownerUrl ?? "");
    conn = createDb(appUrl ?? "");
    await clean();
    await conn.db
      .insert(clients)
      .values(ACCOUNTS.map((accountId) => ({ accountId, walletKind: "hashpack" as const })));
    await conn.db
      .insert(proposals)
      .values([
        row("open", A, { state: "open" }),
        row("signed", B, { state: "signed", fromNode: null, toNode: 5, stake: 100n }),
        row("executed", C, { state: "executed", toNode: 3, stake: 200n }),
        row("expired", D, { state: "expired" }),
        row("other-day", A, { pd: PD + 1, state: "executed" }),
      ]);
  });
  afterAll(async () => {
    await clean();
    await conn.close();
  });

  it("reads a proposal row exactly, bigints intact, and undefined for an unknown id", async () => {
    const p = await getProposal(conn.db, "test-psrc-open");
    expect(p).toMatchObject({
      id: "test-psrc-open",
      pd: PD,
      accountId: A,
      fromNode: 27,
      toNode: 3,
      state: "open",
    });
    expect(p?.stake).toBe(9_007_199_254_740_993n);
    expect(p?.expiresAt).toEqual(new Date((PD * 86_400 + 23 * 3600 + 45 * 60) * 1000));
    expect(await getProposal(conn.db, "test-psrc-missing")).toBeUndefined();
  });

  it("committed moves are the period's signed and executed proposals; open and expired hold no room", async () => {
    expect(await committedMoves(conn.db, PD)).toEqual([
      { from: 27, to: 3, stake: 200n },
      { from: -1, to: 5, stake: 100n },
    ]);
  });

  it("leaves out the proposal being built", async () => {
    expect(await committedMoves(conn.db, PD, { excludeId: "test-psrc-signed" })).toEqual([
      { from: 27, to: 3, stake: 200n },
    ]);
    const src = dbProposalSource(conn.db);
    expect(await src.committedMoves(PD, "test-psrc-executed")).toEqual([{ from: -1, to: 5, stake: 100n }]);
    expect((await src.get("test-psrc-signed"))?.state).toBe("signed");
  });
});
