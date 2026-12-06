import { desc, eq } from "drizzle-orm";
import { networkConfig } from "./schema.ts";
import type { Db } from "./store.ts";

/**
 * Reads of the network's application-properties file (0.0.121, verification test V9). Each row is one
 * read: every setting in the file as name → value text, and the sha256 of the file bytes. Typed values
 * are derived from the stored settings by the hedera package's `extractNetworkConfig`, so the row
 * keeps exactly what the network said.
 *
 * A history of changes, not of reads: recording a file whose sha256 equals the latest row for the same
 * source is "unchanged" and writes nothing.
 */
export interface NetworkConfigRecord {
  readAt: Date;
  /** Where the bytes came from, e.g. "mainnet:0.0.121". */
  source: string;
  /** Every setting in the file, name → value. */
  settings: Record<string, string>;
  /** Setting.data as hex, for the settings that carry it. */
  data?: Record<string, string>;
  /** Payment transaction of the paid query, when there was one. */
  paymentTx?: string;
  /** sha256 of the file bytes, lowercase hex. */
  sha256: string;
}

export interface NetworkConfigRow extends NetworkConfigRecord {
  id: bigint;
}

/** The jsonb `properties` column. */
interface StoredProperties {
  settings: Record<string, string>;
  data?: Record<string, string>;
  paymentTx?: string;
}

export class NetworkConfigRecordError extends Error {
  override name = "NetworkConfigRecordError";
}

const isStringMap = (v: unknown): v is Record<string, string> =>
  typeof v === "object" &&
  v !== null &&
  !Array.isArray(v) &&
  Object.values(v as Record<string, unknown>).every((x) => typeof x === "string");

function parseProperties(v: unknown): StoredProperties {
  if (typeof v !== "object" || v === null) throw new NetworkConfigRecordError("properties is not an object");
  const { settings, data, paymentTx } = v as Record<string, unknown>;
  if (!isStringMap(settings))
    throw new NetworkConfigRecordError("properties.settings must map names to strings");
  if (data !== undefined && !isStringMap(data))
    throw new NetworkConfigRecordError("properties.data must map names to hex strings");
  if (paymentTx !== undefined && (typeof paymentTx !== "string" || paymentTx === ""))
    throw new NetworkConfigRecordError("properties.paymentTx must be a non-empty string");
  return {
    settings,
    ...(data && Object.keys(data).length > 0 ? { data } : {}),
    ...(paymentTx ? { paymentTx } : {}),
  };
}

/** Stores one read unless the latest row for its source already has the same sha256. */
export async function recordNetworkConfig(
  db: Db,
  rec: NetworkConfigRecord,
): Promise<{ id: bigint; status: "inserted" | "unchanged" }> {
  if (!/^[0-9a-f]{64}$/.test(rec.sha256))
    throw new NetworkConfigRecordError("sha256 must be 64 lowercase hex characters");
  if (rec.source.length === 0) throw new NetworkConfigRecordError("source must not be empty");
  if (Number.isNaN(rec.readAt.getTime())) throw new NetworkConfigRecordError("readAt is not a valid date");
  const properties = parseProperties({
    settings: rec.settings,
    ...(rec.data ? { data: rec.data } : {}),
    ...(rec.paymentTx !== undefined ? { paymentTx: rec.paymentTx } : {}),
  });
  return db.transaction(async (tx) => {
    const [latest] = await tx
      .select({ id: networkConfig.id, sha256: networkConfig.sha256 })
      .from(networkConfig)
      .where(eq(networkConfig.source, rec.source))
      .orderBy(desc(networkConfig.readAt), desc(networkConfig.id))
      .limit(1);
    if (latest?.sha256 === rec.sha256) return { id: latest.id, status: "unchanged" as const };
    const [row] = await tx
      .insert(networkConfig)
      .values({ readAt: rec.readAt, source: rec.source, properties, sha256: rec.sha256 })
      .returning({ id: networkConfig.id });
    if (!row) throw new Error("network_config insert returned no row");
    return { id: row.id, status: "inserted" as const };
  });
}

/** The most recent read for a source (default: any source), or null. */
export async function latestNetworkConfig(db: Db, source?: string): Promise<NetworkConfigRow | null> {
  const [r] = await db
    .select()
    .from(networkConfig)
    .where(source === undefined ? undefined : eq(networkConfig.source, source))
    .orderBy(desc(networkConfig.readAt), desc(networkConfig.id))
    .limit(1);
  if (!r) return null;
  const p = parseProperties(r.properties);
  return { id: r.id, readAt: r.readAt, source: r.source, ...p, sha256: r.sha256 };
}
