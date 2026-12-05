#!/usr/bin/env -S npx tsx
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { parseArgs } from "node:util";
import { periodOf } from "@restaker/core";
import { createDb } from "@restaker/db";
import {
  awsKms,
  confirmLedgerMessage,
  kmsSigner,
  Mirror,
  publicMirror,
  runV11,
  sdkSender,
} from "@restaker/hedera";
import { FileArchive } from "./archive/file-archive.ts";
import { loadConfig } from "./config.ts";
import { runDaemon } from "./daemon.ts";
import { formatCheck, runCheck } from "./jobs/check.ts";
import { importArchive } from "./jobs/db-import.ts";
import { runHealth } from "./jobs/health.ts";
import { dbOutbox, runLedgerWriter } from "./jobs/ledger-writer.ts";
import { buildReport, formatReport } from "./jobs/report.ts";
import { runSnapshotJob } from "./jobs/snapshot.ts";
import { createLogger, type Logger } from "./log.ts";
import { runRamp } from "./verification/mirror-ramp.ts";

/** Node account the ledger writer submits through; a failed send is re-signed after expiry. */
const LEDGER_SUBMIT_NODE = "0.0.3";

const USAGE = `restaker-agent <command>

  snapshot [--period N] [--wait-until ISO]   archive one period's snapshot (default: today UTC)
  verify                                     re-hash every archived period and list gaps
  daemon                                     capture today if missing, then every day at 00:00:20 UTC
  check <0.0.x>                              read-only check of one account against today's snapshot
  report                                     R self-check, golden node rates and V10 over the archive
  ramp [--source NAME] [--path P] [--first-index N] [--steps 10,20,30,40,50] [--step-seconds 10] [--out FILE]
                                             V13 (b): request-rate ramp against one mirror source; stops at the first 429.
                                             {i} in --path becomes a counter, so each request misses the CDN cache
  db-import                                  copy every archived period into Postgres (DATABASE_URL)
  health                                     period, archive, mirror lag, outbox and agent balance checks
  ledger-write                               one HCS ledger outbox pass: confirm submitted, then sign (KMS) and send pending.
                                             Needs DATABASE_URL, AGENT_ACCOUNT_ID, LEDGER_TOPIC_ID, KMS_LEDGER_KEY_ID
  v11 [--ed25519-key ID] [--ecdsa-key ID] [--region R] [--out FILE]
                                             V11 on testnet: KMS signatures accepted by Hedera, with the negative control.
                                             Needs AWS credentials, TESTNET_FUNDER_ID and TESTNET_FUNDER_KEY (DER, testnet only)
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
    case "ledger-write": {
      const { databaseUrl, agentAccountId, ledger } = config;
      if (!databaseUrl || !agentAccountId || !ledger.topicId || !ledger.kmsKeyId) {
        process.stderr.write(
          "ledger-write needs DATABASE_URL, AGENT_ACCOUNT_ID, LEDGER_TOPIC_ID and KMS_LEDGER_KEY_ID\n",
        );
        return 64;
      }
      const topicId = ledger.topicId;
      const mirror =
        ledger.network === "mainnet"
          ? buildMirror(log, config.mirrorSources)
          : new Mirror([publicMirror("testnet")]);
      const conn = createDb(databaseUrl);
      const sender = sdkSender(ledger.network);
      try {
        const report = await runLedgerWriter({
          outbox: dbOutbox(conn.db),
          topicId,
          payer: agentAccountId,
          submitNodeAccountId: LEDGER_SUBMIT_NODE,
          signer: await kmsSigner(awsKms(ledger.awsRegion), ledger.kmsKeyId),
          send: (bytes) => sender.send(bytes),
          confirm: (tx, payload) => confirmLedgerMessage(mirror, tx, topicId, payload),
        });
        log[report.problems.length > 0 ? "error" : "info"](
          { ...report, network: ledger.network, topicId },
          "ledger writer pass",
        );
        return report.problems.length > 0 ? 1 : 0;
      } finally {
        sender.close();
        await conn.close();
      }
    }
    case "v11": {
      const { values } = parseArgs({
        args: rest,
        options: {
          "ed25519-key": { type: "string" },
          "ecdsa-key": { type: "string" },
          region: { type: "string", default: process.env["AWS_REGION"] ?? "us-east-1" },
          out: { type: "string" },
        },
      });
      const funderId = process.env["TESTNET_FUNDER_ID"];
      const funderKey = process.env["TESTNET_FUNDER_KEY"];
      if (!funderId || !funderKey || (!values["ed25519-key"] && !values["ecdsa-key"])) {
        process.stderr.write(
          "v11 needs --ed25519-key and/or --ecdsa-key, plus TESTNET_FUNDER_ID and TESTNET_FUNDER_KEY (DER)\n",
        );
        return 64;
      }
      const result = await runV11({
        kms: awsKms(values.region),
        ...(values["ed25519-key"] ? { ed25519KeyId: values["ed25519-key"] } : {}),
        ...(values["ecdsa-key"] ? { ecdsaKeyId: values["ecdsa-key"] } : {}),
        funderAccountId: funderId,
        funderKeyDer: funderKey,
      });
      for (const s of result.steps) log[s.ok ? "info" : "error"](s, s.ok ? "as expected" : "UNEXPECTED");
      if (values.out) {
        mkdirSync(dirname(values.out), { recursive: true });
        writeFileSync(values.out, `${JSON.stringify(result, null, 2)}\n`);
      }
      process.stdout.write(`${JSON.stringify(result.passed)}\n`);
      return result.steps.every((s) => s.ok) ? 0 : 1;
    }
    case "ramp": {
      const { values } = parseArgs({
        args: rest,
        options: {
          source: { type: "string" },
          path: { type: "string", default: "/api/v1/network/stake" },
          steps: { type: "string", default: "10,20,30,40,50" },
          "step-seconds": { type: "string", default: "10" },
          "first-index": { type: "string", default: "0" },
          out: { type: "string" },
        },
      });
      const source = values.source
        ? config.mirrorSources.find((s) => s.name === values.source)
        : config.mirrorSources.at(-1);
      if (!source) {
        process.stderr.write(
          `unknown source ${values.source}; configured: ${config.mirrorSources.map((s) => s.name).join(", ")}\n`,
        );
        return 64;
      }
      const steps = values.steps.split(",").map(Number);
      if (steps.some((r) => !Number.isFinite(r) || r <= 0 || r > 50)) {
        process.stderr.write(
          "steps must be positive and at most 50 RPS (the public mirror's published limit)\n",
        );
        return 64;
      }
      log.info({ source: source.name, path: values.path, steps }, "ramp start");
      const result = await runRamp({
        source,
        path: values.path,
        firstIndex: Number(values["first-index"]),
        steps,
        stepSeconds: Number(values["step-seconds"]),
      });
      if (values.out) {
        mkdirSync(dirname(values.out), { recursive: true });
        writeFileSync(values.out, `${JSON.stringify(result, null, 2)}\n`);
      }
      process.stdout.write(
        `${JSON.stringify({ ...result, samples: `${result.samples.length} samples` }, null, 2)}\n`,
      );
      return 0;
    }
    case "db-import": {
      if (!config.databaseUrl) {
        process.stderr.write("DATABASE_URL is required for db-import\n");
        return 64;
      }
      const conn = createDb(config.databaseUrl);
      try {
        const results = await importArchive(archive, conn.db);
        const bad = (r: (typeof results)[number]) => r.result === "conflict" || r.ledger === "conflict";
        for (const r of results) log[bad(r) ? "error" : "info"](r, "period imported");
        return results.some(bad) ? 2 : 0;
      } finally {
        await conn.close();
      }
    }
    case "health": {
      const conn = config.databaseUrl ? createDb(config.databaseUrl) : undefined;
      try {
        const checks = await runHealth({
          mirror: buildMirror(log, config.mirrorSources),
          archive,
          ...(conn ? { db: conn.db } : {}),
          ...(config.agentAccountId ? { agentAccountId: config.agentAccountId } : {}),
        });
        for (const c of checks) {
          log[c.status === "alert" ? "fatal" : "info"](c, c.status === "alert" ? `ALERT: ${c.name}` : c.name);
        }
        return checks.some((c) => c.status === "alert") ? 1 : 0;
      } finally {
        await conn?.close();
      }
    }
    case "daemon": {
      log.info(
        { archive: config.archiveDir, sources: config.mirrorSources.map((s) => s.name) },
        "daemon start",
      );
      // The pool stays open for the daemon's lifetime; it is optional until the database is deployed.
      const conn = config.databaseUrl ? createDb(config.databaseUrl) : undefined;
      await runDaemon(
        { mirror: buildMirror(log, config.mirrorSources), archive, ...(conn ? { db: conn.db } : {}) },
        log,
      );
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
