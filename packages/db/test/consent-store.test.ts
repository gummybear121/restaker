import { inArray } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { recordConsent, type NewConsent } from "../src/consent-store.ts";
import { clientByAccount } from "../src/holder-reads.ts";
import { migrateDatabase } from "../src/migrate.ts";
import { clients, consents } from "../src/schema.ts";
import { createDb } from "../src/store.ts";

const ownerUrl = process.env["TEST_MIGRATION_DATABASE_URL"];
const appUrl = process.env["TEST_DATABASE_URL"];
// Account IDs no real client has; this file only touches these.
const CODE = "0.0.999400001";
const ACCOUNT = "0.0.999400002";
const OLD = "0.0.999400003";
const ACCOUNTS = [CODE, ACCOUNT, OLD];

const consent = (accountId: string, extra: Partial<NewConsent> = {}): NewConsent => ({
  accountId,
  walletKind: "hashpack",
  tier: "paid",
  termsVersion: "2026-12-05",
  disclosureHash: "c".repeat(64),
  residencyDeclared: "NG",
  ipCountry: null,
  signedChallenge: "sig",
  ts: new Date("2026-12-06T10:00:00.000Z"),
  ...extra,
});

describe.skipIf(!ownerUrl || !appUrl)("consent store (live database)", () => {
  let conn: ReturnType<typeof createDb>;
  const clean = async () => {
    await conn.db.delete(consents).where(inArray(consents.accountId, ACCOUNTS));
    await conn.db.delete(clients).where(inArray(clients.accountId, ACCOUNTS));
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

  it("the holder's ledger choice sets opt_hash_in_ledger, not the column default", async () => {
    const code = await recordConsent(conn.db, consent(CODE, { ledgerIdentity: "code" }));
    expect(code).toMatchObject({ clientCreated: true, optHashInLedger: true });
    const account = await recordConsent(conn.db, consent(ACCOUNT, { ledgerIdentity: "account" }));
    expect(account).toMatchObject({ clientCreated: true, optHashInLedger: false });
    const c = await clientByAccount(conn.db, ACCOUNT);
    expect(c).toMatchObject({ tier: "paid", status: "onboarding", optHashInLedger: false });
    expect(c?.consent).toMatchObject({ id: account.consentId, residencyDeclared: "NG" });
  });

  it("a later consent can change the choice; one without a choice leaves the flag alone", async () => {
    const again = await recordConsent(
      conn.db,
      consent(ACCOUNT, { ledgerIdentity: "code", tier: "free", ts: new Date("2026-12-07T10:00:00.000Z") }),
    );
    expect(again).toMatchObject({ clientCreated: false, optHashInLedger: true });
    const c = await clientByAccount(conn.db, ACCOUNT);
    expect(c).toMatchObject({ tier: "free", optHashInLedger: true });
    expect(c?.consent?.id).toBe(again.consentId);

    await conn.db.insert(clients).values({ accountId: OLD, walletKind: "kabila", optHashInLedger: false });
    const old = await recordConsent(conn.db, consent(OLD));
    expect(old).toMatchObject({ clientCreated: false, optHashInLedger: false });
  });

  it("never changes the client's status", async () => {
    await conn.db
      .update(clients)
      .set({ status: "paused" })
      .where(inArray(clients.accountId, [CODE]));
    await recordConsent(conn.db, consent(CODE, { ledgerIdentity: "account" }));
    expect(await clientByAccount(conn.db, CODE)).toMatchObject({ status: "paused", optHashInLedger: false });
  });
});
