/**
 * Usage: tsx src/backfill/rate-oracle-main.ts <account> [days] [--record <dir>]
 * Writes ~/.restaker/backfill/rate-oracle-<account>-<date>.json. With --record, also saves every mirror
 * response and its URL to <dir>/manifest.json, as a replay fixture for tests.
 * Long runs (the 365-day back-fill) are held until the owner says go.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { stringifyMirrorJson } from "@restaker/core";
import { Mirror } from "@restaker/hedera";
import { loadConfig } from "../config.ts";
import { runRateOracle } from "./rate-oracle.ts";

const args = process.argv.slice(2);
const recordAt = args.indexOf("--record");
const recordDir = recordAt >= 0 ? args[recordAt + 1] : undefined;
const positional = recordAt >= 0 ? args.slice(0, recordAt) : args;
const [accountId, daysArg] = positional;
if (!accountId) throw new Error("usage: rate-oracle-main.ts <account> [days] [--record <dir>]");
const days = Number(daysArg ?? "7");
if (!Number.isInteger(days) || days < 1 || days > 400) throw new Error("days must be 1 to 400");

const recorded: { file: string; url: string }[] = [];
const recordingFetch: typeof fetch = async (input, init) => {
  const res = await fetch(input, init);
  if (!recordDir) return res;
  const text = await res.text();
  const file = `${String(recorded.length + 1).padStart(3, "0")}.json`;
  mkdirSync(recordDir, { recursive: true });
  writeFileSync(join(recordDir, file), text);
  recorded.push({ file, url: String(input) });
  return new Response(text, { status: res.status, headers: res.headers });
};

const config = loadConfig();
const now = new Date();
const run = await runRateOracle(new Mirror(config.mirrorSources, { fetch: recordingFetch }), accountId, {
  days,
  now,
});
const outDir = join(homedir(), ".restaker", "backfill");
mkdirSync(outDir, { recursive: true });
const out = join(outDir, `rate-oracle-${accountId}-${now.toISOString().slice(0, 10)}.json`);
writeFileSync(out, stringifyMirrorJson({ recordedAt: now.toISOString(), ...run }));
if (recordDir) {
  writeFileSync(
    join(recordDir, "manifest.json"),
    JSON.stringify({ recordedAt: now.toISOString(), accountId, days, files: recorded }, null, 1),
  );
}
console.log(
  `${accountId} on node ${run.nodeId}: ${run.observations.length} exact rates, ${run.rejections.length} rejected, ${run.requests} requests → ${out}`,
);
for (const o of run.observations)
  console.log(`  period ${o.period}: rate ${o.rate} (stake ${o.stakeHbar} HBAR)`);
for (const r of run.rejections) console.log(`  period ${r.period}: rejected, ${r.reason}`);
