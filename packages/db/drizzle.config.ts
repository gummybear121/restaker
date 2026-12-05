import { defineConfig } from "drizzle-kit";

// Generates SQL migrations from src/schema.ts into ./migrations. Generation needs no database.
export default defineConfig({
  dialect: "postgresql",
  schema: "./src/schema.ts",
  out: "./migrations",
  strict: true,
});
