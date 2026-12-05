#!/usr/bin/env -S npx tsx
import { parseArgs } from "node:util";
import { periodOf } from "@restaker/core";
import { Mirror } from "@restaker/hedera";
import { FileArchive } from "./archive/file-archive.ts";
import { loadConfig } from "./config.ts";
import { runDaemon } from "./daemon.ts";
import { formatCheck, runCheck } from "./jobs/check.ts";
import { buildReport, formatReport } from "./jobs/report.ts";
import { runSnapshotJob } from "./jobs/snapshot.ts";
import { createLogger, type Logger } from "./log.ts";

const USAGE = `restaker-agent <command>

  snapshot [--period N] [--wait-until ISO]   archive one period's snapshot (default: today UTC)
  verify                                     re-hash every archived period and list gaps
  daemon                                     capture today if missing, then every day at 00:00:20 UTC
  check <0.0.x>                              read-only check of one account against today's snapshot
  report                                     R self-check, golden node rates and V10 over the archive
`;

function buildMirror(log: Logger, sources: ReturnType<typeof loadConfig>["mirrorSources"]): Mirror {
  return new Mirror(sources, {
    retry: {
      onRetry: (i) =>
        log.warn({ attempt: i.attempt, delayMs: i.delayMs, err: String(i.error) }, "mirror retry"),
    },
    onFailover: (i) =>
      log.error({ from: i.from, to: i.to, path: i.path, err: String(i.error) }, "mirror failover"),
  });
}

export async function main(argv: string[]): Promise<number> {
  const [command, ...rest] = argv;
  const config = loadConfig();
  const log = createLogger(config.logLevel);
  const archive = new FileArchive(config.archiveDir);

  switch (command) {
    case "snapshot": {
      const { values } = parseArgs({
        args: rest,
        options: { period: { type: "string" }, "wait-until": { type: "string" } },
      });
      const period = values.period ? Number(values.period) : periodOf(Date.now() / 1000);
      const waitUntil = values["wait-until"] ? new Date(values["wait-until"]) : undefined;
      const summary = await runSnapshotJob(
        { mirror: buildMirror(log, config.mirrorSources), archive },
        { period, ...(waitUntil ? { waitUntil } : {}) },
      );
      log.info({ summary, archive: archive.periodDir(period) }, "snapshot archived");
      return summary.status === "conflict" ? 2 : 0;
    }
    case "verify": {
      let bad = 0;
      for (const p of archive.periods()) {
        const problems = archive.verify(p);
        if (problems.length > 0) bad += 1;
        log[problems.length ? "error" : "info"]({ period: p, problems }, "archive period checked");
      }
      const gaps = archive.gaps();
      log[gaps.length ? "error" : "info"]({ periods: archive.periods().length, gaps }, "archive verified");
      return bad > 0 || gaps.length > 0 ? 1 : 0;
    }
    case "check": {
      const id = rest[0];
      if (!id) {
        process.stderr.write(USAGE);
        return 64;
      }
      process.stdout.write(`${formatCheck(await runCheck(buildMirror(log, config.mirrorSources), id))}\n`);
      return 0;
    }
    case "report": {
      const report = buildReport(archive);
      process.stdout.write(`${formatReport(report)}\n`);
      const failed =
        report.integrityProblems.length > 0 ||
        report.rateChecks.some((c) => !c.ok && c.exact) ||
        report.golden.some((g) => g.mismatches.length > 0);
      return failed ? 1 : 0;
    }
    case "daemon": {
      log.info(
        { archive: config.archiveDir, sources: config.mirrorSources.map((s) => s.name) },
        "daemon start",
      );
      await runDaemon({ mirror: buildMirror(log, config.mirrorSources), archive }, log);
      return 0;
    }
    default:
      process.stderr.write(USAGE);
      return command ? 64 : 0;
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (err: unknown) => {
      process.stderr.write(`${err instanceof Error ? (err.stack ?? err.message) : String(err)}\n`);
      process.exit(1);
    },
  );
}
