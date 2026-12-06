import { eq } from "drizzle-orm";
import { clients, consents } from "./schema.ts";
import type { Db } from "./store.ts";

/**
 * One consent given at onboarding (core `ConsentRecord`, stored as its hash plus the columns the
 * dashboard and audits read). packages/db does not depend on core, so the caller passes the hash
 * (core `consentHash`) and the record's fields.
 */
export interface NewConsent {
  accountId: string;
  walletKind: (typeof clients.$inferInsert)["walletKind"];
  tier: NonNullable<(typeof clients.$inferInsert)["tier"]>;
  termsVersion: string;
  /** core consentHash(record): sha256 hex of the canonical record. */
  disclosureHash: string;
  /** The record's `residence` (ISO 3166-1 alpha-2), as declared by the holder. */
  residencyDeclared: string;
  /** Country from the request IP, if known. */
  ipCountry: string | null;
  /** The challenge the wallet signed, as stored proof. */
  signedChallenge: string;
  ts: Date;
  /**
   * The record's `ledgerIdentity`: "code" sets clients.opt_hash_in_ledger, "account" clears it. Absent on
   * records made before the choice existed: the stored flag is left as it is (a new client keeps the
   * column default, hashed).
   */
  ledgerIdentity?: "account" | "code";
}

export interface RecordedConsent {
  consentId: bigint;
  /** True when this consent created the clients row. */
  clientCreated: boolean;
  /** clients.opt_hash_in_ledger after this consent. */
  optHashInLedger: boolean;
}

/**
 * Stores a consent and brings the client row in line with it, in one transaction: the client is
 * created if new (status onboarding), its tier and wallet kind follow the consent, and
 * opt_hash_in_ledger follows `ledgerIdentity` when the record carries one. Status is never changed here.
 */
export async function recordConsent(db: Db, c: NewConsent): Promise<RecordedConsent> {
  return db.transaction(async (tx) => {
    const optHash = c.ledgerIdentity === undefined ? undefined : c.ledgerIdentity === "code";
    const [existing] = await tx
      .select({ accountId: clients.accountId })
      .from(clients)
      .where(eq(clients.accountId, c.accountId))
      .for("update");
    const [client] = existing
      ? await tx
          .update(clients)
          .set({
            tier: c.tier,
            walletKind: c.walletKind,
            ...(optHash === undefined ? {} : { optHashInLedger: optHash }),
          })
          .where(eq(clients.accountId, c.accountId))
          .returning({ optHashInLedger: clients.optHashInLedger })
      : await tx
          .insert(clients)
          .values({
            accountId: c.accountId,
            tier: c.tier,
            walletKind: c.walletKind,
            ...(optHash === undefined ? {} : { optHashInLedger: optHash }),
          })
          .returning({ optHashInLedger: clients.optHashInLedger });
    const [consent] = await tx
      .insert(consents)
      .values({
        accountId: c.accountId,
        termsVersion: c.termsVersion,
        disclosureHash: c.disclosureHash,
        residencyDeclared: c.residencyDeclared,
        ipCountry: c.ipCountry,
        signedChallenge: c.signedChallenge,
        ts: c.ts,
      })
      .returning({ id: consents.id });
    if (!client || !consent) throw new Error(`consent for ${c.accountId} was not stored`);
    return { consentId: consent.id, clientCreated: !existing, optHashInLedger: client.optHashInLedger };
  });
}
