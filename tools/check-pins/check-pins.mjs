#!/usr/bin/env node
// Pin check (build plan Section 3.7 rules, Phase 1 task A1).
// 1. Every dependency in every workspace package.json is an exact version or workspace:*.
// 2. Packages pinned by the plan keep exactly the plan's version, per package.
// Exit 1 with a list of violations.
import { readdirSync, readFileSync, existsSync } from "node:fs";
import { join } from "node:path";

const ROOT = new URL("../..", import.meta.url).pathname;

/** Plan pins, Section 3.7. Key "*" applies to every package; otherwise the workspace package name. */
const PLAN_PINS = {
  "*": { zod: "4.6.7", pino: "10.4.0", vitest: "5.1.2" },
  "@restaker/agent": { "pg-boss": "12.41.0", "@hiero-ledger/sdk": "2.90.1" },
  "@restaker/api": { fastify: "5.12.8", "@hiero-ledger/sdk": "2.90.1" },
  "@restaker/hedera": { "@hiero-ledger/sdk": "2.90.1" },
  "@restaker/db": { "drizzle-orm": "0.45.4" },
  "@restaker/web": {
    next: "16.5.0",
    "@hashgraph/hedera-wallet-connect": "2.1.3",
    "@hiero-ledger/sdk": "2.79.0",
    "@reown/appkit": "1.8.24",
  },
};

const EXACT = /^\d+\.\d+\.\d+(-[\w.]+)?$/;

function manifests() {
  const out = [join(ROOT, "package.json")];
  for (const group of ["apps", "packages", "tools"]) {
    const dir = join(ROOT, group);
    if (!existsSync(dir)) continue;
    for (const d of readdirSync(dir)) {
      const p = join(dir, d, "package.json");
      if (existsSync(p)) out.push(p);
    }
  }
  return out;
}

const problems = [];
for (const file of manifests()) {
  const pkg = JSON.parse(readFileSync(file, "utf8"));
  const name = pkg.name ?? file;
  const deps = { ...pkg.dependencies, ...pkg.devDependencies, ...pkg.optionalDependencies };
  const pins = { ...PLAN_PINS["*"], ...(PLAN_PINS[name] ?? {}) };
  for (const [dep, range] of Object.entries(deps)) {
    if (range.startsWith("workspace:")) continue;
    if (!EXACT.test(range)) problems.push(`${name}: ${dep}@${range} is not an exact version`);
    if (pins[dep] && pins[dep] !== range)
      problems.push(`${name}: ${dep}@${range} but the plan pins ${pins[dep]}`);
  }
}

if (problems.length) {
  process.stderr.write(`Pin check failed:\n${problems.map((p) => `  - ${p}`).join("\n")}\n`);
  process.exit(1);
}
process.stdout.write(`Pin check OK (${manifests().length} manifests)\n`);
