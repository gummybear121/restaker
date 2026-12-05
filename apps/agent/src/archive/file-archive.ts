import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ArchivedFile } from "@restaker/hedera";
import { snapshotDigest } from "@restaker/hedera";

/**
 * Local snapshot archive (build plan Section 3.4: "Restaker's own archive, from day one").
 *
 * Layout, one directory per staking period, identical to the golden-test fixtures:
 *   pd-20792/manifest.json
 *   pd-20792/network-stake.json, network-nodes-1.json, ...   role "snapshot": covered by the digest
 *   pd-20792/account-0.0.800.json, nodestakeupdate.json      role "attachment": intraday readings
 *
 * Snapshot files are write-once. A later fetch with a different digest is kept under conflicts/
 * and reported, never overwritten. Postgres and object storage replace this in task D2.
 */

export type FileRole = "snapshot" | "attachment";

export interface ManifestEntry {
  file: string;
  role: FileRole;
  url: string;
  source: string;
  fetched_at: string;
  sha256: string;
}

export interface Manifest {
  period: number;
  /** snapshotDigest over the snapshot-role files, in order. */
  sha256: string;
  files: ManifestEntry[];
}

export type WriteStatus = "written" | "unchanged" | "conflict";

function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function entry(f: ArchivedFile, role: FileRole): ManifestEntry {
  return { file: f.name, role, url: f.url, source: f.source, fetched_at: f.fetchedAt, sha256: f.sha256 };
}

export class FileArchive {
  readonly dir: string;

  constructor(dir: string) {
    this.dir = dir;
    mkdirSync(dir, { recursive: true });
  }

  periodDir(period: number): string {
    return join(this.dir, `pd-${period}`);
  }

  has(period: number): boolean {
    return existsSync(join(this.periodDir(period), "manifest.json"));
  }

  periods(): number[] {
    return readdirSync(this.dir)
      .map((d) => /^pd-(\d+)$/.exec(d)?.[1])
      .filter((p): p is string => p !== undefined)
      .map(Number)
      .sort((a, b) => a - b);
  }

  manifest(period: number): Manifest {
    return JSON.parse(readFileSync(join(this.periodDir(period), "manifest.json"), "utf8")) as Manifest;
  }

  readFile(period: number, name: string): string {
    return readFileSync(join(this.periodDir(period), name), "utf8");
  }

  /** Writes a period's snapshot atomically. Same digest twice is a no-op; a different one is a conflict. */
  writeSnapshot(
    period: number,
    digest: string,
    files: readonly ArchivedFile[],
  ): { status: WriteStatus; path: string } {
    if (snapshotDigest(files) !== digest) throw new Error("digest does not match files");
    const target = this.periodDir(period);
    if (this.has(period)) {
      if (this.manifest(period).sha256 === digest) return { status: "unchanged", path: target };
      const path = join(this.dir, "conflicts", `pd-${period}-${digest.slice(0, 12)}`);
      if (!existsSync(path)) this.writeDir(path, { period, sha256: digest, files: [] }, files, "snapshot");
      return { status: "conflict", path };
    }
    this.writeDir(target, { period, sha256: digest, files: [] }, files, "snapshot");
    return { status: "written", path: target };
  }

  /** Adds an intraday reading to an archived period. Write-once per file name. */
  attach(period: number, file: ArchivedFile): WriteStatus {
    if (!this.has(period)) throw new Error(`period ${period} is not archived`);
    const m = this.manifest(period);
    const existing = m.files.find((f) => f.file === file.name);
    if (existing) return existing.sha256 === file.sha256 ? "unchanged" : "conflict";
    const dir = this.periodDir(period);
    writeFileSync(join(dir, file.name), file.text, { flag: "wx" });
    m.files.push(entry(file, "attachment"));
    this.writeAtomic(join(dir, "manifest.json"), `${JSON.stringify(m, null, 2)}\n`);
    return "written";
  }

  /** Re-hashes every file of a period (task D3 integrity job). Returns problems; empty means intact. */
  verify(period: number): string[] {
    const m = this.manifest(period);
    const problems: string[] = [];
    for (const f of m.files) {
      const path = join(this.periodDir(period), f.file);
      if (!existsSync(path)) problems.push(`${f.file}: missing`);
      else if (sha256Hex(readFileSync(path, "utf8")) !== f.sha256) problems.push(`${f.file}: hash mismatch`);
    }
    const snapshotFiles = m.files
      .filter((f) => f.role === "snapshot")
      .map((f) => ({ name: f.file, sha256: f.sha256 }));
    if (snapshotDigest(snapshotFiles) !== m.sha256) problems.push("manifest digest mismatch");
    return problems;
  }

  /** Periods missing between the first and last archived period. */
  gaps(): number[] {
    const ps = this.periods();
    const first = ps[0];
    const last = ps.at(-1);
    if (first === undefined || last === undefined) return [];
    const have = new Set(ps);
    const out: number[] = [];
    for (let p = first; p <= last; p++) if (!have.has(p)) out.push(p);
    return out;
  }

  private writeDir(target: string, m: Manifest, files: readonly ArchivedFile[], role: FileRole): void {
    const tmp = `${target}.tmp-${process.pid}-${randomBytes(4).toString("hex")}`;
    mkdirSync(tmp, { recursive: true });
    for (const f of files) {
      if (sha256Hex(f.text) !== f.sha256) throw new Error(`${f.name}: sha256 does not match its text`);
      writeFileSync(join(tmp, f.name), f.text, { flag: "wx" });
    }
    const manifest: Manifest = { ...m, files: files.map((f) => entry(f, role)) };
    writeFileSync(join(tmp, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
    renameSync(tmp, target);
  }

  private writeAtomic(path: string, text: string): void {
    const tmp = `${path}.tmp-${process.pid}-${randomBytes(4).toString("hex")}`;
    writeFileSync(tmp, text);
    renameSync(tmp, path);
  }
}
