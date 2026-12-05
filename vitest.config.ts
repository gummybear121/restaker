import { defineConfig } from "vitest/config";

// One root config; every package's tests run from here.
// Build plan Section 5: no mocks of chain data. Fixtures are real stored mainnet snapshots.
export default defineConfig({
  test: {
    include: ["{apps,packages,tools}/*/src/**/*.test.ts", "{apps,packages,tools}/*/test/**/*.test.ts"],
    environment: "node",
    passWithNoTests: true,
  },
});
