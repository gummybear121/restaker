import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dirname, "fixtures", "mainnet");

export interface RawSnapshotFixture {
  period: number;
  stake: string;
  nodePages: string[];
}

/** Raw text of an archived real mainnet snapshot, exactly as the mirror returned it. */
export function loadSnapshotFixture(period: number): RawSnapshotFixture {
  const dir = join(ROOT, `pd-${period}`);
  const pages = readdirSync(dir)
    .filter((f) => /^network-nodes-\d+\.json$/.test(f))
    .sort((a, b) => Number(/\d+/.exec(a)?.[0]) - Number(/\d+/.exec(b)?.[0]));
  return {
    period,
    stake: readFileSync(join(dir, "network-stake.json"), "utf8"),
    nodePages: pages.map((f) => readFileSync(join(dir, f), "utf8")),
  };
}

/** Every archived period, ascending. */
export function fixturePeriods(): number[] {
  return readdirSync(ROOT)
    .map((d) => /^pd-(\d+)$/.exec(d)?.[1])
    .filter((p): p is string => p !== undefined)
    .map(Number)
    .sort((a, b) => a - b);
}
