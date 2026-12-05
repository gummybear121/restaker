import { readFileSync } from "node:fs";
import { join } from "node:path";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import pg from "pg";

const PKG = join(import.meta.dirname, "..");
/** Arbitrary constant key for pg_advisory_lock ("restaker" in ASCII, truncated to int4 range). */
const MIGRATION_LOCK = 0x72657374;

/**
 * Applies pending migrations as the owner role, then re-applies grants.sql so the application role
 * can use new tables but can never UPDATE, DELETE or TRUNCATE audit_log.
 */
export async function migrateDatabase(ownerUrl: string): Promise<void> {
  const client = new pg.Client({ connectionString: ownerUrl });
  await client.connect();
  try {
    // Concurrent runs (several deploys, parallel test files) queue here instead of racing.
    await client.query("SELECT pg_advisory_lock($1)", [MIGRATION_LOCK]);
    await migrate(drizzle(client), { migrationsFolder: join(PKG, "migrations") });
    await client.query(readFileSync(join(PKG, "sql", "grants.sql"), "utf8"));
  } finally {
    await client.end(); // ends the session, which releases the advisory lock
  }
}

if (process.argv[1] === import.meta.filename) {
  const url = process.env["MIGRATION_DATABASE_URL"];
  if (!url) {
    process.stderr.write("MIGRATION_DATABASE_URL (owner role) is required\n");
    process.exit(64);
  }
  await migrateDatabase(url);
  process.stdout.write("migrations and grants applied\n");
}
