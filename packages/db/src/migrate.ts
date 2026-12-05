import { readFileSync } from "node:fs";
import { join } from "node:path";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import pg from "pg";

const PKG = join(import.meta.dirname, "..");

/**
 * Applies pending migrations as the owner role, then re-applies grants.sql so the application role
 * can use new tables but can never UPDATE, DELETE or TRUNCATE audit_log.
 */
export async function migrateDatabase(ownerUrl: string): Promise<void> {
  const pool = new pg.Pool({ connectionString: ownerUrl, max: 1 });
  try {
    await migrate(drizzle(pool), { migrationsFolder: join(PKG, "migrations") });
    await pool.query(readFileSync(join(PKG, "sql", "grants.sql"), "utf8"));
  } finally {
    await pool.end();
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
