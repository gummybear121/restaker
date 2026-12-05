import { decodeLedgerMessage } from "@restaker/core";
import { costs, createDb, ledgerOutbox } from "@restaker/db";
import { eq, like } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { migrateDatabase } from "../../../../packages/db/src/migrate.ts";
import { PeriodNotFinishedError, queueHcsCost } from "./ledger-costs.ts";

const ownerUrl = process.env["TEST_MIGRATION_DATABASE_URL"];
const appUrl = process.env["TEST_DATABASE_URL"];
const PD = 99989; // a period no real data uses
const NOW = new Date((PD + 2) * 86_400_000); // a day after PD ends

describe.skipIf(!ownerUrl || !appUrl)("queueHcsCost (live database)", () => {
  let conn: ReturnType<typeof createDb>;
  const clean = async () => {
    await conn.db.delete(costs).where(like(costs.id, "hcs:test-costs-%"));
    await conn.db.delete(ledgerOutbox).where(eq(ledgerOutbox.msgId, `cost:hcs:${PD}`));
  };
  beforeAll(async () => {
    await migrateDatabase(ownerUrl ?? "");
    conn = createDb(appUrl ?? "");
    await clean();
  });
  afterAll(async () => {
    await clean();
    await conn.close();
  });

  it("queues nothing for a period without ledger messages", async () => {
    expect(await queueHcsCost(conn.db, PD, NOW)).toEqual({ period: PD, result: "no-messages" });
  });

  it("queues one cost:hcs message with the exact sum, timestamped at the period's close", async () => {
    await conn.db.insert(costs).values([
      {
        id: "hcs:test-costs-1",
        kind: "hcs",
        amount: 620_999n,
        currency: "tinybar",
        txId: "test-costs-1",
        pd: PD,
      },
      {
        id: "hcs:test-costs-2",
        kind: "hcs",
        amount: 641_002n,
        currency: "tinybar",
        txId: "test-costs-2",
        pd: PD,
      },
    ]);
    const r = await queueHcsCost(conn.db, PD, NOW);
    expect(r).toEqual({ period: PD, result: "queued", amount: 1_262_001n, messages: 2 });

    const [row] = await conn.db
      .select()
      .from(ledgerOutbox)
      .where(eq(ledgerOutbox.msgId, `cost:hcs:${PD}`));
    const msg = decodeLedgerMessage(row?.payload ?? "");
    expect(msg).toMatchObject({ t: "cost", kind: "hcs", amt: "1262001", cur: "tinybar", pd: PD });
    expect(msg.ts).toBe(new Date((PD + 1) * 86_400_000).toISOString());

    // A re-run is the same message: a duplicate, not a second cost
    expect((await queueHcsCost(conn.db, PD, NOW)).result).toBe("duplicate");
  });

  it("refuses a period that has not ended", async () => {
    await expect(queueHcsCost(conn.db, PD, new Date((PD * 86_400 + 3_600) * 1000))).rejects.toThrow(
      PeriodNotFinishedError,
    );
  });
});
