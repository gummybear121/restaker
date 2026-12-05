import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ArchivedFile } from "@restaker/hedera";
import { sha256Hex, snapshotDigest } from "@restaker/hedera";
import { FileArchive } from "../archive/file-archive.ts";
import { buildReport, formatReport } from "./report.ts";

const FIXTURE = join(import.meta.dirname, "../../../../packages/core/test/fixtures/mainnet/pd-20792");
const files = (): ArchivedFile[] =>
  ["network-stake.json", "network-nodes-1.json", "network-nodes-2.json"].map((name) => {
    const text = readFileSync(join(FIXTURE, name), "utf8");
    return { name, url: name, source: "fixture", fetchedAt: "t", sha256: sha256Hex(text), text };
  });

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "restaker-report-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("buildReport on an archive holding the real period 20792", () => {
  it("verifies integrity, reproduces R and waits for a second day for golden and V10", () => {
    const a = new FileArchive(dir);
    const f = files();
    a.writeSnapshot(20792, snapshotDigest(f), f);
    const r = buildReport(a);
    expect(r.periods).toEqual([20792]);
    expect(r.integrityProblems).toEqual([]);
    expect(r.rateChecks[0]?.ok).toBe(true);
    expect(r.golden).toEqual([]);
    expect(r.v10Verdict).toBe("unclear");
    expect(formatReport(r)).toContain("period 20791: published 4967, computed 4967–4967 → OK");
  });
});
