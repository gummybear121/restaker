import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ArchivedFile } from "@restaker/hedera";
import { sha256Hex, snapshotDigest } from "@restaker/hedera";
import { FileArchive } from "./file-archive.ts";

const FIXTURE = join(
  import.meta.dirname,
  "..",
  "..",
  "..",
  "..",
  "packages",
  "core",
  "test",
  "fixtures",
  "mainnet",
  "pd-20792",
);

/** The real period-20792 snapshot files, as fetchSnapshot would return them. */
function realFiles(): ArchivedFile[] {
  return ["network-stake.json", "network-nodes-1.json", "network-nodes-2.json"].map((name) => {
    const text = readFileSync(join(FIXTURE, name), "utf8");
    return {
      name,
      url: `https://mainnet-public.mirrornode.hedera.com/${name}`,
      source: "public-mainnet",
      fetchedAt: "2026-12-05T14:03:01.000Z",
      sha256: sha256Hex(text),
      text,
    };
  });
}

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "restaker-archive-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("FileArchive", () => {
  it("writes a period once and verifies it intact", () => {
    const a = new FileArchive(dir);
    const files = realFiles();
    expect(a.writeSnapshot(20792, snapshotDigest(files), files).status).toBe("written");
    expect(a.periods()).toEqual([20792]);
    expect(a.verify(20792)).toEqual([]);
    expect(a.readFile(20792, "network-stake.json")).toBe(files[0]?.text);
  });

  it("treats the same digest as unchanged", () => {
    const a = new FileArchive(dir);
    const files = realFiles();
    a.writeSnapshot(20792, snapshotDigest(files), files);
    expect(a.writeSnapshot(20792, snapshotDigest(files), files).status).toBe("unchanged");
  });

  it("never overwrites: a different snapshot for the same period goes to conflicts/", () => {
    const a = new FileArchive(dir);
    const files = realFiles();
    a.writeSnapshot(20792, snapshotDigest(files), files);
    const changed = files.map((f, i) =>
      i === 2 ? { ...f, text: `${f.text} `, sha256: sha256Hex(`${f.text} `) } : f,
    );
    const res = a.writeSnapshot(20792, snapshotDigest(changed), changed);
    expect(res.status).toBe("conflict");
    expect(res.path).toContain("conflicts");
    expect(a.manifest(20792).sha256).toBe(snapshotDigest(files));
  });

  it("adds attachments outside the digest, write-once per name", () => {
    const a = new FileArchive(dir);
    const files = realFiles();
    a.writeSnapshot(20792, snapshotDigest(files), files);
    const text = readFileSync(join(FIXTURE, "account-0.0.800.json"), "utf8");
    const att: ArchivedFile = {
      name: "account-0.0.800.json",
      url: "u",
      source: "s",
      fetchedAt: "t",
      text,
      sha256: sha256Hex(text),
    };
    expect(a.attach(20792, att)).toBe("written");
    expect(a.attach(20792, att)).toBe("unchanged");
    expect(a.manifest(20792).sha256).toBe(snapshotDigest(files));
    expect(a.verify(20792)).toEqual([]);
  });

  it("detects tampering and gaps", () => {
    const a = new FileArchive(dir);
    const files = realFiles();
    a.writeSnapshot(20792, snapshotDigest(files), files);
    a.writeSnapshot(20794, snapshotDigest(files), files);
    writeFileSync(join(a.periodDir(20792), "network-nodes-2.json"), "{}");
    expect(a.verify(20792)).toEqual(["network-nodes-2.json: hash mismatch"]);
    expect(a.gaps()).toEqual([20793]);
  });

  it("refuses files whose text does not match their hash", () => {
    const a = new FileArchive(dir);
    const files = realFiles();
    const bad = files.map((f, i) => (i === 0 ? { ...f, text: "{}" } : f));
    expect(() => a.writeSnapshot(20792, snapshotDigest(bad), bad)).toThrow(/sha256/);
  });
});
