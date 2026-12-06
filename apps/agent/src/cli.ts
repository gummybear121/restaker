#!/usr/bin/env -S npx tsx
import { mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { parseArgs } from "node:util";
import { capitalLedgerMessage, encodeLedgerMessage, periodOf } from "@restaker/core";
import type { Db } from "@restaker/db";
import {
  createDb,
  enqueueLedgerMessage,
  isControlKey,
  KillSwitchError,
  listControls,
  setControl,
  listLeavingSuggestions,
  confirmLeaving,
  rejectLeaving,
  clearLeaving,
  OpsError,
} from "@restaker/db";
import {
  awsKms,
  confirmFeePull,
  confirmPayoutTrigger,
  fetchCryptoAllowance,
  findFeeInvoicePayment,
  fetchAccount,
  fetchNetworkNodes,
  PAYOUT_TRIGGER_METHODS,
  type PayoutTriggerMethod,
  checkLedgerTopic,
  confirmLedgerMessage,
  createLedgerTopic,
  LEDGER_TOPIC_MEMO,
  Mirror,
  publicMirror,
  runV11,
  sdkSender,
  setAgentKeyList,
} from "@restaker/hedera";
import { FileArchive } from "./archive/file-archive.ts";
import {
  archivedNodeIds,
  BACKFILL_MIN_INTERVAL_MS,
  dbCandidateSource,
  fileBackfillWriter,
  formatNodeLine,
  pacedFetch,
  parseBackfillRatesArgs,
  RateBackfillError,
  runRateBackfill,
} from "./backfill/rate-backfill.ts";
import { loadConfig } from "./config.ts";
import { type DaemonJobs, runDaemon } from "./daemon.ts";
import { formatCheck, runCheck } from "./jobs/check.ts";
import { runAccountCrawl } from "./jobs/crawl-accounts.ts";
import { accountIdHolderRef, dbReconcileStore, runReconcile, saltedHolderRef } from "./jobs/reconcile.ts";
import { runReserveMonitor } from "./jobs/reserve-monitor.ts";
import {
  archiveMetricsSnapshots,
  dbMetricsStore,
  formatWeeklyMetrics,
  outboxLedger,
  runWeeklyMetrics,
  WeeklyMetricsError,
  weeklyMetricsJson,
} from "./jobs/weekly-metrics.ts";
import {
  archiveSnapshotSource,
  dbFeeEngineStore,
  type FeeEngineReport,
  mirrorAccountSource as feeMirrorAccountSource,
  mirrorBalanceSource,
  runFeeEngine,
} from "./jobs/fee-engine.ts";
import { dbNodeEventStore, formatNodeEventsSummary, runNodeEventsJob } from "./jobs/node-events.ts";
import { attention, buildOpsView, formatOpsView, opsViewJson } from "./jobs/ops-view.ts";
import { dbScanSource, runSegmentStats, SegmentStatsError } from "./jobs/segment-stats.ts";
import { dbScanLossStore, runScanLosses } from "./jobs/scan-losses.ts";
import {
  archiveSnapshots,
  dbShadowProposals,
  formatShadowReport,
  runShadowCheck,
  ShadowCheckError,
  shadowReportJson,
} from "./jobs/shadow-check.ts";
import { dbPayoutTriggerStore, type PayoutKeeperReport, runPayoutKeeper } from "./jobs/payout-keeper.ts";
import {
  dbProposalStore,
  mirrorAccountSource,
  runProposals,
  SigningWindowClosedError,
} from "./jobs/propose.ts";
import { StaleSnapshotError } from "./jobs/crawl-accounts.ts";
import { loadArchivedSnapshot } from "./jobs/report.ts";
import { importArchive } from "./jobs/db-import.ts";
import { type HealthDeps, runHealth } from "./jobs/health.ts";
import { PeriodNotFinishedError, queueHcsCost } from "./jobs/ledger-costs.ts";
import { dbPnlDailyDeps, runPnlDaily } from "./jobs/pnl-daily.ts";
import { dbAllowanceStore, runAllowanceWatch } from "./jobs/allowances.ts";
import { dbHolderAlertDeps, formatHolderAlertsSummary, runHolderAlerts } from "./jobs/holder-alerts.ts";
import { dbOutbox, runLedgerWriter, type LedgerWriterReport } from "./jobs/ledger-writer.ts";
import { buildReport, formatReport } from "./jobs/report.ts";
import { runSnapshotJob } from "./jobs/snapshot.ts";
import { createLogger, type Logger } from "./log.ts";
import { healthSigners, ledgerSigner, operatorSigner, signerRequirement, signerSource } from "./signers.ts";
import {
  recordHealth,
  recordMirrorFailover,
  recordMirrorRetry,
  shutdownTelemetry,
  startTelemetry,
} from "./telemetry.ts";
import { runRamp } from "./verification/mirror-ramp.ts";

/** Node account the ledger writer submits through; a failed send is re-signed after expiry. */
const LEDGER_SUBMIT_NODE = "0.0.3";

const USAGE = `restaker-agent <command>

  snapshot [--period N] [--wait-until ISO]   archive one period's snapshot (default: today UTC)
  verify                                     re-hash every archived period and list gaps
  daemon [--once]                            capture today if missing, then every day at 00:00:20 UTC, and run the
                                             Section 4.5 schedule (reconcile hourly, proposals, payouts, fees, reserve).
                                             --once: one pass (capture today if missing, every job due so far today),
                                             then exit; for a scheduler such as GitHub Actions
  check <0.0.x>                              read-only check of one account against today's snapshot
  report                                     R self-check, golden node rates and V10 over the archive
  ramp [--source NAME] [--path P] [--first-index N] [--steps 10,20,30,40,50] [--step-seconds 10] [--out FILE]
                                             V13 (b): request-rate ramp against one mirror source; stops at the first 429.
                                             {i} in --path becomes a counter, so each request misses the CDN cache
  db-import                                  copy every archived period into Postgres (DATABASE_URL)
  reconcile                                  hourly: confirm, expire or close open proposals from the mirror (DATABASE_URL;
                                             RESTAKER_NETWORK picks the mirror, default testnet; LEDGER_HOLDER_SALT hashes
                                             opted-in holders)
  reserve-monitor                            0.0.800 b, drain and projected 85M dates (base/stress); exit 1 on alert
  allowances                                 watch clients' HBAR allowances to the agent; publish changes, alert on
                                             revoked or below the next fee (DATABASE_URL, AGENT_ACCOUNT_ID); exit 1 on alert
  weekly-metrics --out FILE [--week-ending N] [--json]
                                             aggregate weekly dashboard from the ledger, the archive and the database
  fee-engine [--execute] [--assess-only]     assess last month and publish fee_assessed; testnet also pulls (mainnet:
                                             shadow, never signs). Dry run unless --execute (DATABASE_URL, AGENT_ACCOUNT_ID;
                                             pulls also KMS_OPERATOR_KEY_ID, or AGENT_OPERATOR_PRIVATE_KEY on testnet)
  node-events [--period N] [--no-mirror]     store node events and open leaving suggestions for review (DATABASE_URL)
  holder-alerts [--period N]                 compute and store each client's alerts for the period; no delivery
                                             (DATABASE_URL)
  leaving [list [--all] | confirm|reject|clear <node> --reason TEXT --actor NAME]
                                             review leaving flags; only a confirmed flag excludes a node
  ops [--json]                               operator view: outbox, controls, leaving flags, audit and health
  shadow-check [--period N | --from N --to N] [--mode shadow|actual] [--out FILE] [--json]
                                             proposals vs the next snapshots: buffer breaches, rate error (internal)
  segment-stats --out FILE [--scan-id N] [--min-hbar N]
                                             aggregate-only public segment numbers from the latest crawl
  scan-losses [--scan-id N]                  recompute a stored crawl's reward lost per year per segment (default: the
                                             latest scan) from its rows and its period's archived snapshot, and store
                                             it for /v1/mainnet/segments. No mirror requests (DATABASE_URL)
  crawl-accounts --max-pages N | --all [--min-hbar 10000] [--out FILE]
                                             weekly crawl of accounts at or above the minimum, classified against today's
                                             snapshot; prints segment totals and stake per removed node_id. ~1,057 pages
                                             of 100 at ≤10 req/s when --all. Only a whole crawl is stored (DATABASE_URL)
  backfill-rates [--days N] [--nodes 3,4,5] [--out DIR] [--resume] [--min-coverage 0.8] [--max-candidates 5]
                                             D4 (V13 fallback): rebuild each node's daily rate for the last N days
                                             (default 365, every node in the latest archived snapshot) with the rate
                                             oracle. Candidates per node: the newest stored crawl's node-staked,
                                             rewards-on accounts, largest balance first (up to 5), until coverage
                                             reaches --min-coverage. Serial at ≤10 req/s. Writes node-<id>.json as each
                                             node finishes, then rates.json, to --out (default
                                             ~/.restaker/backfill/rates-<UTC date>); --resume skips nodes already
                                             written for the same period range. Exit 1 if a node failed (DATABASE_URL)
  health                                     period, archive, mirror lag, outbox, agent balance and runway, KMS (or
                                             which testnet env keys sign), formula drift, node events and 0.0.800 reserve
  control [proposals|fee_pulls on|off --reason TEXT --actor NAME]
                                             kill switch: list both switches, or turn one on or off (audited)
  propose [--now ISO]                        write today's proposals (wf-v1) after the snapshot (DATABASE_URL)
  payout-keeper [--execute] [--method M]     trigger payouts that protect fees and the 365-day window; dry run
                                             unless --execute (DATABASE_URL, AGENT_ACCOUNT_ID, KMS_OPERATOR_KEY_ID or
                                             AGENT_OPERATOR_PRIVATE_KEY on testnet)
  ledger-write                               one HCS ledger outbox pass: confirm submitted, then sign and send pending.
                                             Needs DATABASE_URL, AGENT_ACCOUNT_ID, LEDGER_TOPIC_ID and KMS_LEDGER_KEY_ID
                                             (or AGENT_LEDGER_PRIVATE_KEY on testnet)
  ledger-costs [--period N]                  queue the cost:hcs message for a finished period (default: yesterday)
  pnl-daily [--period N]                     queue cost:hcs then pnl_daily for a finished period (default: yesterday)
  ledger-capital <tinybar> <from 0.0.x> <tx id> [note]
                                             queue a capital ledger message for builder funding (kept out of revenue)
  bootstrap topic|keylist|check-topic [--recovery-key DER] [--execute]
                                             One-time, after V11: create the ledger topic (no admin key), set the agent key
                                             to 1-of-2 {operator, recovery}, or check the topic on the mirror. Dry run unless
                                             --execute. Needs AGENT_ACCOUNT_ID and both keys: KMS_OPERATOR_KEY_ID and
                                             KMS_LEDGER_KEY_ID, or on testnet AGENT_OPERATOR_PRIVATE_KEY and
                                             AGENT_LEDGER_PRIVATE_KEY (LEDGER_NETWORK=testnet)
  v11 [--ed25519-key ID] [--ecdsa-key ID] [--region R] [--out FILE]
                                             V11 on testnet: KMS signatures accepted by Hedera, with the negative control.
                                             Needs AWS credentials, TESTNET_FUNDER_ID and TESTNET_FUNDER_KEY (DER, testnet only)

Signing keys: KMS_OPERATOR_KEY_ID / KMS_LEDGER_KEY_ID (AWS KMS, any network). On testnet only
(LEDGER_NETWORK=testnet) AGENT_OPERATOR_PRIVATE_KEY / AGENT_LEDGER_PRIVATE_KEY may stand in for them (DER hex,
or 0x-hex ECDSA); they are refused on mainnet, and a KMS key ID wins when both are set.
`;

/**
 * The HCS ledger writer for the configured network, or undefined until the agent account, ledger
 * topic and ledger key (KMS, or a testnet env key) all exist. Each pass confirms submitted messages,
 * then signs and sends pending ones.
 */
function ledgerWriterFor(
  config: ReturnType<typeof loadConfig>,
  log: Logger,
  db: Db,
): { pass: () => Promise<LedgerWriterReport>; close: () => void } | undefined {
  const { agentAccountId, ledger } = config;
  const { topicId } = ledger;
  const signer = ledgerSigner(config);
  if (!agentAccountId || !topicId || !signer) return undefined;
  const mirror =
    ledger.network === "mainnet"
      ? buildMirror(log, config.mirrorSources)
      : new Mirror([publicMirror("testnet")]);
  const sender = sdkSender(ledger.network);
  return {
    pass: async () =>
      runLedgerWriter({
        outbox: dbOutbox(db),
        topicId,
        payer: agentAccountId,
        submitNodeAccountId: LEDGER_SUBMIT_NODE,
        signer: await signer(),
        send: (bytes) => sender.send(bytes),
        confirm: (tx, payload) => confirmLedgerMessage(mirror, tx, topicId, payload),
      }),
    close: () => sender.close(),
  };
}

/**
 * Health deps for the agent's keys and account: the KMS key IDs to probe, the roles signing with testnet
 * env keys (named, not probed), and on testnet the testnet mirror for the agent account's balance.
 */
function agentHealthDeps(
  config: ReturnType<typeof loadConfig>,
): Pick<HealthDeps, "kms" | "localSigners" | "agentMirror"> {
  const { kmsKeyIds, localSigners } = healthSigners(config);
  return {
    ...(kmsKeyIds.length > 0 ? { kms: { client: awsKms(config.ledger.awsRegion), keyIds: kmsKeyIds } } : {}),
    ...(localSigners.length > 0 ? { localSigners } : {}),
    ...(config.ledger.network === "testnet" ? { agentMirror: new Mirror([publicMirror("testnet")]) } : {}),
  };
}

/** The mainnet mirror sources, or the public testnet mirror (as the reconcile and payout-keeper cases pick). */
function mirrorForNetwork(
  log: Logger,
  config: ReturnType<typeof loadConfig>,
  network: "mainnet" | "testnet",
): Mirror {
  return network === "mainnet"
    ? buildMirror(log, config.mirrorSources)
    : new Mirror([publicMirror("testnet")]);
}

/**
 * The payout keeper as the `payout-keeper` case builds it, or undefined without AGENT_ACCOUNT_ID and an
 * operator key (KMS_OPERATOR_KEY_ID, or AGENT_OPERATOR_PRIVATE_KEY on testnet). Dry run unless `execute`.
 */
function payoutKeeperFor(
  config: ReturnType<typeof loadConfig>,
  log: Logger,
  db: Db,
  archive: FileArchive,
  execute: boolean,
): { run: (preAssessment?: boolean) => Promise<PayoutKeeperReport>; close: () => void } | undefined {
  const { agentAccountId, ledger } = config;
  const signer = operatorSigner(config);
  if (!agentAccountId || !signer) return undefined;
  const mirror = mirrorForNetwork(log, config, ledger.network);
  const sender = sdkSender(ledger.network);
  const salt = process.env["LEDGER_HOLDER_SALT"];
  const holderRef = salt ? saltedHolderRef(salt) : accountIdHolderRef;
  return {
    run: async (preAssessment) => {
      const latest = archive.periods().at(-1);
      return runPayoutKeeper(
        {
          store: dbPayoutTriggerStore(db),
          account: async (id) => (await fetchAccount(mirror, id)).account,
          liveNodeIds: async () =>
            latest === undefined
              ? new Set((await fetchNetworkNodes(mirror)).map((n) => n.node_id))
              : new Set(loadArchivedSnapshot(archive, latest).nodes.map((n) => n.nodeId)),
          payer: agentAccountId,
          submitNodeAccountId: LEDGER_SUBMIT_NODE,
          signer: await signer(),
          send: (bytes) => sender.send(bytes),
          confirm: (tx, account) => confirmPayoutTrigger(mirror, tx, account),
          holderRef,
        },
        {
          now: new Date(),
          dryRun: !execute,
          confirmAfterMs: 15_000,
          ...(preAssessment ? { preAssessment } : {}),
        },
      );
    },
    close: () => sender.close(),
  };
}

/**
 * The daemon's job runners (daemon.ts SCHEDULE), each built as its CLI command builds it. Jobs that need
 * the database are off without DATABASE_URL; the payout keeper also needs AGENT_ACCOUNT_ID and an
 * operator key (KMS_OPERATOR_KEY_ID, or AGENT_OPERATOR_PRIVATE_KEY on testnet) and stays a dry run unless PAYOUT_KEEPER_EXECUTE=1; health runs only with
 * DAEMON_HEALTH=1 (launchd's com.restaker.health already runs it every 10 minutes and notifies).
 */
function daemonJobs(
  config: ReturnType<typeof loadConfig>,
  log: Logger,
  archive: FileArchive,
  mirror: Mirror,
  db: Db | undefined,
  keeper: ReturnType<typeof payoutKeeperFor>,
): DaemonJobs {
  const jobs: DaemonJobs = {
    reserveMonitor: async () => {
      const full = runReserveMonitor(archive, { now: new Date() });
      const r = { ...full, rates: `${full.rates.base.length} days (base, stress) omitted` };
      if (r.alert) log.fatal(r, "ALERT: 0.0.800 reserve");
      return r;
    },
  };
  if (process.env["DAEMON_HEALTH"] === "1") {
    jobs.health = async () => {
      const checks = await runHealth({
        mirror,
        archive,
        ...(db ? { db } : {}),
        ...(config.agentAccountId ? { agentAccountId: config.agentAccountId } : {}),
        ...agentHealthDeps(config),
      });
      recordHealth(checks);
      for (const c of checks) if (c.status === "alert") log.fatal(c, `ALERT: ${c.name}`);
      return { alerts: checks.filter((c) => c.status === "alert").map((c) => c.name), checks: checks.length };
    };
  }
  if (!db) return jobs;

  const network = process.env["RESTAKER_NETWORK"] === "mainnet" ? "mainnet" : "testnet";
  const reconcileMirror = mirrorForNetwork(log, config, network);
  const salt = process.env["LEDGER_HOLDER_SALT"];
  jobs.reconcile = async () => {
    const r = await runReconcile(
      {
        mirror: reconcileMirror,
        store: dbReconcileStore(db),
        holderRef: salt ? saltedHolderRef(salt) : accountIdHolderRef,
      },
      { now: new Date() },
    );
    if (r.closed.some((c) => c.result === "ledger-conflict"))
      log.error({ network, ...r }, "reconcile conflict");
    return { network, ...r };
  };
  jobs.nodeEvents = async () => {
    const s = await runNodeEventsJob({ archive, store: dbNodeEventStore(db), mirror });
    if (s.mirror.status === "failed") log.warn({ detail: s.mirror.detail }, "node-events mirror feed failed");
    return formatNodeEventsSummary(s);
  };
  jobs.holderAlerts = async () => {
    const s = await runHolderAlerts(dbHolderAlertDeps(db, mirror, archive), { now: new Date() });
    for (const e of s.errors) log.error(e, "holder alert failed");
    return formatHolderAlertsSummary(s);
  };
  jobs.proposals = async () => {
    try {
      return await runProposals({
        archive,
        store: dbProposalStore(db),
        accounts: mirrorAccountSource(mirror),
      });
    } catch (e) {
      if (
        e instanceof KillSwitchError ||
        e instanceof SigningWindowClosedError ||
        e instanceof StaleSnapshotError
      ) {
        log.warn({ err: e.message }, "propose refused");
        return { refused: e.message };
      }
      throw e;
    }
  };
  jobs.shadowCheck = async () => {
    try {
      const r = await runShadowCheck({
        snapshots: archiveSnapshots(archive),
        proposals: dbShadowProposals(db),
      });
      if (r.breaches > 0) log.warn({ from: r.from, breaches: r.breaches }, "shadow-check breaches");
      return { ...r, days: `${r.days.length} day report(s) omitted` };
    } catch (e) {
      if (e instanceof ShadowCheckError) return { skipped: e.message };
      throw e;
    }
  };
  const agentAccountId = config.agentAccountId;
  if (agentAccountId) {
    const allowanceMirror = mirrorForNetwork(log, config, config.ledger.network);
    jobs.allowances = async () => {
      const report = await runAllowanceWatch(
        {
          mirror: allowanceMirror,
          store: dbAllowanceStore(db),
          agentAccountId,
          holderRef: salt ? saltedHolderRef(salt) : accountIdHolderRef,
        },
        { now: new Date() },
      );
      for (const a of report.alerts) log.fatal(a, "ALERT: allowance");
      return { clients: report.clients, changes: report.changes.length, alerts: report.alerts.length };
    };
  }
  jobs.pnlDaily = async () => {
    const r = await runPnlDaily(dbPnlDailyDeps(db));
    if (r.result === "conflict") log.error(r, "pnl_daily conflict: a fee or cost arrived after publication");
    return r;
  };
  if (keeper) {
    jobs.payoutKeeper = () => keeper.run();
    jobs.preAssessment = () => keeper.run(true);
  }
  // Fee engine: assess at 02:00 on the 1st, collect at 03:00 (testnet only; mainnet stays shadow).
  // Dry run unless FEE_ENGINE_EXECUTE=1. crawlAccounts (Sunday 02:00) stays manual for now.
  const fees = feeEngineFor(config, log, db, archive, process.env["FEE_ENGINE_EXECUTE"] === "1");
  if (fees) {
    const summarise = (r: FeeEngineReport) => {
      if (r.problems.length > 0) log.warn({ problems: r.problems }, "fee-engine problems");
      return r;
    };
    jobs.assessFees = async () => summarise(await fees.run(false));
    jobs.collectFees = async () => summarise(await fees.run(true));
  }
  return jobs;
}

/**
 * The fee engine as the `fee-engine` case builds it, or undefined without AGENT_ACCOUNT_ID. Collection
 * (testnet only; mainnet is shadow) also needs an operator key (KMS_OPERATOR_KEY_ID or
 * AGENT_OPERATOR_PRIVATE_KEY). Dry run unless `execute`.
 */
function feeEngineFor(
  config: ReturnType<typeof loadConfig>,
  log: Logger,
  db: Db,
  archive: FileArchive,
  execute: boolean,
): { run: (collect: boolean) => Promise<FeeEngineReport>; close: () => void } | undefined {
  const { agentAccountId, ledger } = config;
  if (!agentAccountId) return undefined;
  const network = ledger.network;
  const mirror = mirrorForNetwork(log, config, network);
  const salt = process.env["LEDGER_HOLDER_SALT"];
  const signer = operatorSigner(config);
  const sender = network === "testnet" && signer ? sdkSender("testnet") : undefined;
  return {
    run: async (collect) =>
      runFeeEngine(
        {
          store: dbFeeEngineStore(db),
          snapshots: archiveSnapshotSource(archive),
          balanceAt: mirrorBalanceSource(mirror),
          account: feeMirrorAccountSource(mirror),
          allowance: (owner, spender) => fetchCryptoAllowance(mirror, owner, spender),
          holderRef: salt ? saltedHolderRef(salt) : accountIdHolderRef,
          agent: agentAccountId,
          ...(collect && sender && signer
            ? {
                collect: {
                  signer: await signer(),
                  submitNodeAccountId: LEDGER_SUBMIT_NODE,
                  send: (bytes: Uint8Array) => sender.send(bytes),
                  confirm: (tx, expect) => confirmFeePull(mirror, tx, expect),
                  invoicePayment: (expect, from) => findFeeInvoicePayment(mirror, expect, from),
                },
              }
            : {}),
        },
        { now: new Date(), network, dryRun: !execute, confirmAfterMs: 15_000 },
      ),
    close: () => sender?.close(),
  };
}

function buildMirror(
  log: Logger,
  sources: ReturnType<typeof loadConfig>["mirrorSources"],
  fetchImpl?: typeof fetch,
): Mirror {
  return new Mirror(sources, {
    ...(fetchImpl ? { fetch: fetchImpl } : {}),
    retry: {
      onRetry: (i) => {
        recordMirrorRetry(i);
        log.warn({ attempt: i.attempt, delayMs: i.delayMs, err: String(i.error) }, "mirror retry");
      },
    },
    onFailover: (i) => {
      recordMirrorFailover(i);
      log.error({ from: i.from, to: i.to, path: i.path, err: String(i.error) }, "mirror failover");
    },
  });
}

export async function main(argv: string[]): Promise<number> {
  const [command, ...rest] = argv;
  const config = loadConfig();
  const log = createLogger(config.logLevel);
  startTelemetry({ log });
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
      if (!databaseUrl || !agentAccountId || !ledger.topicId || !signerSource(config, "ledger")) {
        process.stderr.write(
          `ledger-write needs DATABASE_URL, AGENT_ACCOUNT_ID, LEDGER_TOPIC_ID and ${signerRequirement("ledger")}\n`,
        );
        return 64;
      }
      const conn = createDb(databaseUrl);
      const writer = ledgerWriterFor(config, log, conn.db);
      try {
        const report = await writer?.pass();
        if (!report) return 64;
        log[report.problems.length > 0 ? "error" : "info"](
          {
            ...report,
            network: ledger.network,
            topicId: ledger.topicId,
            signer: signerSource(config, "ledger"),
          },
          "ledger writer pass",
        );
        return report.problems.length > 0 ? 1 : 0;
      } finally {
        writer?.close();
        await conn.close();
      }
    }
    case "reconcile": {
      if (!config.databaseUrl) {
        process.stderr.write("reconcile needs DATABASE_URL\n");
        return 64;
      }
      const network = process.env["RESTAKER_NETWORK"] === "mainnet" ? "mainnet" : "testnet";
      const mirror =
        network === "mainnet"
          ? buildMirror(log, config.mirrorSources)
          : new Mirror([publicMirror("testnet")]);
      const salt = process.env["LEDGER_HOLDER_SALT"];
      const conn = createDb(config.databaseUrl);
      try {
        const r = await runReconcile(
          {
            mirror,
            store: dbReconcileStore(conn.db),
            holderRef: salt ? saltedHolderRef(salt) : accountIdHolderRef,
          },
          { now: new Date() },
        );
        const conflict = r.closed.some((c) => c.result === "ledger-conflict");
        log[conflict || r.errors.length > 0 || r.unexplained.length > 0 ? "warn" : "info"](
          { network, ...r },
          "reconcile",
        );
        return conflict ? 2 : 0;
      } finally {
        await conn.close();
      }
    }
    case "control": {
      if (!config.databaseUrl) {
        process.stderr.write("control needs DATABASE_URL\n");
        return 64;
      }
      const { values, positionals } = parseArgs({
        args: rest,
        allowPositionals: true,
        options: { reason: { type: "string" }, actor: { type: "string" } },
      });
      const conn = createDb(config.databaseUrl);
      try {
        if (positionals.length === 0) {
          log.info({ controls: await listControls(conn.db) }, "operator controls");
          return 0;
        }
        const [key, state] = positionals;
        if (
          !key ||
          !isControlKey(key) ||
          (state !== "on" && state !== "off") ||
          !values.reason ||
          !values.actor
        ) {
          process.stderr.write("usage: control <proposals|fee_pulls> <on|off> --reason TEXT --actor NAME\n");
          return 64;
        }
        const control = await setControl(conn.db, key, {
          enabled: state === "on",
          reason: values.reason,
          actor: values.actor,
        });
        log.warn({ control }, `control ${key} ${state}`);
        return 0;
      } finally {
        await conn.close();
      }
    }
    case "propose": {
      if (!config.databaseUrl) {
        process.stderr.write("propose needs DATABASE_URL\n");
        return 64;
      }
      const { values } = parseArgs({ args: rest, options: { now: { type: "string" } } });
      const conn = createDb(config.databaseUrl);
      try {
        const summary = await runProposals(
          {
            archive,
            store: dbProposalStore(conn.db),
            accounts: mirrorAccountSource(buildMirror(log, config.mirrorSources)),
          },
          values.now ? { now: new Date(values.now) } : {},
        );
        log.info(summary, "propose");
        return 0;
      } catch (e) {
        if (
          e instanceof KillSwitchError ||
          e instanceof SigningWindowClosedError ||
          e instanceof StaleSnapshotError
        ) {
          log.warn({ err: e.message }, "propose refused");
          return 75;
        }
        throw e;
      } finally {
        await conn.close();
      }
    }
    case "payout-keeper": {
      const { values } = parseArgs({
        args: rest,
        options: { execute: { type: "boolean" }, method: { type: "string" } },
      });
      const { databaseUrl, agentAccountId, ledger } = config;
      const operator = operatorSigner(config);
      if (!databaseUrl || !agentAccountId || !operator) {
        process.stderr.write(
          `payout-keeper needs DATABASE_URL, AGENT_ACCOUNT_ID and ${signerRequirement("operator")}\n`,
        );
        return 64;
      }
      const method = values.method;
      if (method !== undefined && !(PAYOUT_TRIGGER_METHODS as readonly string[]).includes(method)) {
        process.stderr.write(`--method must be one of ${PAYOUT_TRIGGER_METHODS.join(", ")}\n`);
        return 64;
      }
      const mirror =
        ledger.network === "mainnet"
          ? buildMirror(log, config.mirrorSources)
          : new Mirror([publicMirror("testnet")]);
      const sender = sdkSender(ledger.network);
      const conn = createDb(databaseUrl);
      try {
        const latest = archive.periods().at(-1);
        const report = await runPayoutKeeper(
          {
            store: dbPayoutTriggerStore(conn.db),
            account: async (id) => (await fetchAccount(mirror, id)).account,
            liveNodeIds: async () =>
              latest === undefined
                ? new Set((await fetchNetworkNodes(mirror)).map((n) => n.node_id))
                : new Set(loadArchivedSnapshot(archive, latest).nodes.map((n) => n.nodeId)),
            payer: agentAccountId,
            submitNodeAccountId: LEDGER_SUBMIT_NODE,
            signer: await operator(),
            ...(method ? { method: method as PayoutTriggerMethod } : {}),
            send: (bytes) => sender.send(bytes),
            confirm: (tx, account) => confirmPayoutTrigger(mirror, tx, account),
            holderRef: process.env["LEDGER_HOLDER_SALT"]
              ? saltedHolderRef(process.env["LEDGER_HOLDER_SALT"])
              : accountIdHolderRef,
          },
          { now: new Date(), dryRun: !values.execute, confirmAfterMs: 15_000 },
        );
        log[report.failed.length > 0 ? "warn" : "info"](report, "payout-keeper");
        return 0;
      } finally {
        sender.close();
        await conn.close();
      }
    }
    case "shadow-check": {
      if (!config.databaseUrl) {
        process.stderr.write("shadow-check needs DATABASE_URL\n");
        return 64;
      }
      const { values } = parseArgs({
        args: rest,
        options: {
          period: { type: "string" },
          from: { type: "string" },
          to: { type: "string" },
          mode: { type: "string" },
          out: { type: "string" },
          json: { type: "boolean" },
        },
      });
      if (values.mode !== undefined && values.mode !== "shadow" && values.mode !== "actual") {
        process.stderr.write("--mode must be shadow or actual\n");
        return 64;
      }
      const conn = createDb(config.databaseUrl);
      try {
        const report = await runShadowCheck(
          { snapshots: archiveSnapshots(archive), proposals: dbShadowProposals(conn.db) },
          {
            ...(values.period ? { period: Number(values.period) } : {}),
            ...(values.from ? { from: Number(values.from) } : {}),
            ...(values.to ? { to: Number(values.to) } : {}),
            ...(values.mode ? { mode: values.mode as "shadow" | "actual" } : {}),
            ...(values.out ? { out: values.out } : {}),
          },
        );
        process.stdout.write(
          values.json ? `${shadowReportJson(report)}\n` : `${formatShadowReport(report)}\n`,
        );
        return report.breaches > 0 ? 1 : 0;
      } catch (e) {
        if (e instanceof ShadowCheckError) {
          process.stderr.write(`shadow-check: ${e.message}\n`);
          return 75;
        }
        throw e;
      } finally {
        await conn.close();
      }
    }
    case "segment-stats": {
      if (!config.databaseUrl) {
        process.stderr.write("segment-stats needs DATABASE_URL\n");
        return 64;
      }
      const { values } = parseArgs({
        args: rest,
        options: { out: { type: "string" }, "scan-id": { type: "string" }, "min-hbar": { type: "string" } },
      });
      if (!values.out) {
        process.stderr.write("segment-stats needs --out FILE\n");
        return 64;
      }
      const conn = createDb(config.databaseUrl);
      try {
        const stats = await runSegmentStats(
          { archive, scans: dbScanSource(conn.db) },
          {
            out: values.out,
            ...(values["scan-id"] ? { scanId: BigInt(values["scan-id"]) } : {}),
            ...(values["min-hbar"]
              ? { crawlThresholdTinybar: BigInt(values["min-hbar"]) * 100_000_000n }
              : {}),
          },
        );
        log.info({ out: values.out, period: stats.period }, "segment-stats written");
        return 0;
      } catch (e) {
        if (e instanceof SegmentStatsError || e instanceof StaleSnapshotError) {
          process.stderr.write(`segment-stats: ${e.message}\n`);
          return 75;
        }
        throw e;
      } finally {
        await conn.close();
      }
    }
    case "scan-losses": {
      if (!config.databaseUrl) {
        process.stderr.write("scan-losses needs DATABASE_URL\n");
        return 64;
      }
      const { values } = parseArgs({ args: rest, options: { "scan-id": { type: "string" } } });
      const scanIdArg = values["scan-id"];
      if (scanIdArg !== undefined && !/^[1-9]\d*$/.test(scanIdArg)) {
        process.stderr.write("--scan-id must be a scan ID (Unix seconds)\n");
        return 64;
      }
      const conn = createDb(config.databaseUrl);
      try {
        const r = await runScanLosses(
          { archive, scans: dbScanSource(conn.db), store: dbScanLossStore(conn.db) },
          scanIdArg === undefined ? {} : { scanId: BigInt(scanIdArg) },
        );
        const json = JSON.stringify(r, (_k, v: unknown) => (typeof v === "bigint" ? v.toString() : v), 2);
        process.stdout.write(`${json}\n`);
        if (r.reclassified > 0) {
          log.warn(
            { scanId: r.scanId, reclassified: r.reclassified },
            "re-check disagrees with stored segments",
          );
        }
        log.info({ scanId: r.scanId, period: r.period, accounts: r.accounts }, "scan-losses stored");
        return 0;
      } catch (e) {
        if (e instanceof SegmentStatsError || e instanceof StaleSnapshotError) {
          process.stderr.write(`scan-losses: ${e.message}\n`);
          return 75;
        }
        throw e;
      } finally {
        await conn.close();
      }
    }
    case "node-events": {
      if (!config.databaseUrl) {
        process.stderr.write("node-events needs DATABASE_URL\n");
        return 64;
      }
      const { values } = parseArgs({
        args: rest,
        options: { period: { type: "string" }, "no-mirror": { type: "boolean" } },
      });
      const conn = createDb(config.databaseUrl);
      try {
        const summary = await runNodeEventsJob(
          {
            archive,
            store: dbNodeEventStore(conn.db),
            ...(values["no-mirror"] ? {} : { mirror: buildMirror(log, config.mirrorSources) }),
          },
          values.period ? { period: Number(values.period) } : {},
        );
        process.stdout.write(`${formatNodeEventsSummary(summary)}\n`);
        return summary.mirror.status === "failed" ? 1 : 0;
      } finally {
        await conn.close();
      }
    }
    case "holder-alerts": {
      if (!config.databaseUrl) {
        process.stderr.write("holder-alerts needs DATABASE_URL\n");
        return 64;
      }
      const { values } = parseArgs({ args: rest, options: { period: { type: "string" } } });
      const conn = createDb(config.databaseUrl);
      try {
        const s = await runHolderAlerts(
          dbHolderAlertDeps(conn.db, buildMirror(log, config.mirrorSources), archive),
          values.period ? { period: Number(values.period), now: new Date() } : { now: new Date() },
        );
        process.stdout.write(`${formatHolderAlertsSummary(s)}\n`);
        return s.errors.length > 0 ? 1 : 0;
      } finally {
        await conn.close();
      }
    }
    case "leaving": {
      if (!config.databaseUrl) {
        process.stderr.write("leaving needs DATABASE_URL\n");
        return 64;
      }
      const { values, positionals } = parseArgs({
        args: rest,
        allowPositionals: true,
        options: { all: { type: "boolean" }, reason: { type: "string" }, actor: { type: "string" } },
      });
      const [action = "list", node] = positionals;
      const conn = createDb(config.databaseUrl);
      try {
        if (action === "list") {
          const suggestions = await listLeavingSuggestions(conn.db, { state: values.all ? "all" : "open" });
          log.info({ suggestions }, "leaving suggestions");
          return 0;
        }
        const review = { confirm: confirmLeaving, reject: rejectLeaving, clear: clearLeaving }[action];
        if (!review || node === undefined || !/^\d+$/.test(node) || !values.reason || !values.actor) {
          process.stderr.write(
            "usage: leaving [list [--all]] | confirm|reject|clear <node> --reason TEXT --actor NAME\n",
          );
          return 64;
        }
        const result = await review(conn.db, Number(node), { reason: values.reason, actor: values.actor });
        log.warn({ result }, `leaving ${action} node ${node}`);
        return 0;
      } catch (e) {
        if (e instanceof OpsError) {
          process.stderr.write(`leaving: ${e.message}\n`);
          return 1;
        }
        throw e;
      } finally {
        await conn.close();
      }
    }
    case "ops": {
      if (!config.databaseUrl) {
        process.stderr.write("ops needs DATABASE_URL\n");
        return 64;
      }
      const { values } = parseArgs({ args: rest, options: { json: { type: "boolean" } } });
      const conn = createDb(config.databaseUrl);
      try {
        const view = await buildOpsView({
          db: conn.db,
          health: {
            mirror: buildMirror(log, config.mirrorSources),
            archive,
            ...(config.agentAccountId ? { agentAccountId: config.agentAccountId } : {}),
            ...agentHealthDeps(config),
          },
        });
        process.stdout.write(
          values.json ? `${JSON.stringify(opsViewJson(view), null, 2)}\n` : `${formatOpsView(view)}\n`,
        );
        return attention(view).length > 0 ? 1 : 0;
      } finally {
        await conn.close();
      }
    }
    case "fee-engine": {
      const { values } = parseArgs({
        args: rest,
        options: { execute: { type: "boolean" }, "assess-only": { type: "boolean" } },
      });
      if (!config.databaseUrl || !config.agentAccountId) {
        process.stderr.write("fee-engine needs DATABASE_URL and AGENT_ACCOUNT_ID\n");
        return 64;
      }
      const conn = createDb(config.databaseUrl);
      const fees = feeEngineFor(config, log, conn.db, archive, values.execute === true);
      try {
        if (!fees) return 64;
        const report = await fees.run(!values["assess-only"]);
        log[report.problems.length > 0 ? "warn" : "info"](report, "fee-engine");
        return report.problems.length > 0 ? 1 : 0;
      } finally {
        fees?.close();
        await conn.close();
      }
    }
    case "weekly-metrics": {
      if (!config.databaseUrl) {
        process.stderr.write("weekly-metrics needs DATABASE_URL\n");
        return 64;
      }
      const { values } = parseArgs({
        args: rest,
        options: { out: { type: "string" }, "week-ending": { type: "string" }, json: { type: "boolean" } },
      });
      if (!values.out) {
        process.stderr.write("weekly-metrics needs --out FILE\n");
        return 64;
      }
      const conn = createDb(config.databaseUrl);
      try {
        const r = await runWeeklyMetrics(
          {
            ledger: outboxLedger(conn.db),
            snapshots: archiveMetricsSnapshots(archive),
            store: dbMetricsStore(conn.db),
          },
          {
            out: values.out,
            ...(values["week-ending"] ? { weekEnding: Number(values["week-ending"]) } : {}),
          },
        );
        process.stdout.write(values.json ? `${weeklyMetricsJson(r)}\n` : `${formatWeeklyMetrics(r)}\n`);
        return 0;
      } catch (e) {
        if (e instanceof WeeklyMetricsError) {
          process.stderr.write(`weekly-metrics: ${e.message}\n`);
          return 75;
        }
        throw e;
      } finally {
        await conn.close();
      }
    }
    case "pnl-daily": {
      if (!config.databaseUrl) {
        process.stderr.write("pnl-daily needs DATABASE_URL\n");
        return 64;
      }
      const { values } = parseArgs({ args: rest, options: { period: { type: "string" } } });
      const conn = createDb(config.databaseUrl);
      try {
        const r = await runPnlDaily(
          dbPnlDailyDeps(conn.db),
          values.period ? { period: Number(values.period) } : {},
        );
        log[r.result === "conflict" ? "error" : "info"](r, "pnl-daily");
        return r.result === "conflict" ? 1 : 0;
      } catch (e) {
        if (e instanceof PeriodNotFinishedError) {
          process.stderr.write(`pnl-daily: ${e.message}\n`);
          return 75;
        }
        throw e;
      } finally {
        await conn.close();
      }
    }
    case "allowances": {
      if (!config.databaseUrl || !config.agentAccountId) {
        process.stderr.write("allowances needs DATABASE_URL and AGENT_ACCOUNT_ID\n");
        return 64;
      }
      const salt = process.env["LEDGER_HOLDER_SALT"];
      const conn = createDb(config.databaseUrl);
      try {
        const report = await runAllowanceWatch(
          {
            mirror: mirrorForNetwork(log, config, config.ledger.network),
            store: dbAllowanceStore(conn.db),
            agentAccountId: config.agentAccountId,
            holderRef: salt ? saltedHolderRef(salt) : accountIdHolderRef,
          },
          { now: new Date() },
        );
        log[report.alerts.length > 0 ? "fatal" : "info"](report, "allowances");
        return report.alerts.length > 0 ? 1 : 0;
      } finally {
        await conn.close();
      }
    }
    case "reserve-monitor": {
      const full = runReserveMonitor(archive, { now: new Date() });
      const r = { ...full, rates: `${full.rates.base.length} days (base, stress) omitted` };
      log[r.alert ? "fatal" : "info"](r, r.alert ? "ALERT: 0.0.800 reserve" : "0.0.800 reserve");
      return r.alert ? 1 : 0;
    }
    case "crawl-accounts": {
      const { values } = parseArgs({
        args: rest,
        options: {
          "max-pages": { type: "string" },
          all: { type: "boolean" },
          "min-hbar": { type: "string" },
          out: { type: "string" },
        },
      });
      const maxPages = values["max-pages"] === undefined ? undefined : Number(values["max-pages"]);
      if ((maxPages === undefined) === !values.all || (maxPages !== undefined && !(maxPages >= 1))) {
        process.stderr.write("crawl-accounts needs exactly one of --max-pages N (N ≥ 1) or --all\n");
        return 64;
      }
      const minHbar = values["min-hbar"] ?? "10000";
      if (!/^[1-9]\d*$/.test(minHbar)) {
        process.stderr.write("--min-hbar must be a positive whole number of HBAR\n");
        return 64;
      }
      const conn = config.databaseUrl ? createDb(config.databaseUrl) : undefined;
      try {
        const r = await runAccountCrawl(
          { mirror: buildMirror(log, config.mirrorSources), archive, ...(conn ? { db: conn.db } : {}) },
          {
            minTinybar: BigInt(minHbar) * 100_000_000n,
            ...(maxPages === undefined ? {} : { maxPages }),
            onPage: (page, n) => {
              if (page % 50 === 0) log.info({ page, accounts: n }, "crawl progress");
            },
          },
        );
        const json = JSON.stringify(r, (_k, v: unknown) => (typeof v === "bigint" ? v.toString() : v), 2);
        if (values.out) {
          mkdirSync(dirname(values.out), { recursive: true });
          writeFileSync(values.out, `${json}\n`);
        }
        process.stdout.write(`${json}\n`);
        log.info(
          {
            scanId: r.scanId,
            pages: r.pages,
            complete: r.complete,
            accounts: r.summary.accounts,
            stored: r.stored,
          },
          "account crawl done",
        );
        return 0;
      } finally {
        await conn?.close();
      }
    }
    case "backfill-rates": {
      if (!config.databaseUrl) {
        process.stderr.write("backfill-rates needs DATABASE_URL (the stored crawl picks the candidates)\n");
        return 64;
      }
      const parsed = parseBackfillRatesArgs(rest);
      if (!parsed.ok) {
        process.stderr.write(`backfill-rates: ${parsed.error}\n`);
        return 64;
      }
      const a = parsed.args;
      const now = new Date();
      const out =
        a.out ?? join(homedir(), ".restaker", "backfill", `rates-${now.toISOString().slice(0, 10)}`);
      const paced = pacedFetch(fetch, { minIntervalMs: BACKFILL_MIN_INTERVAL_MS });
      const conn = createDb(config.databaseUrl);
      try {
        const r = await runRateBackfill(
          {
            mirror: buildMirror(log, config.mirrorSources, paced.fetch),
            candidates: dbCandidateSource(conn.db),
            writer: fileBackfillWriter(out),
            defaultNodes: () => archivedNodeIds(archive),
            now: () => now,
            requestCount: paced.requests,
            onCandidate: (nodeId, c, coverage) =>
              log.info(
                { nodeId, account: c.accountId, outcome: c.outcome, added: c.added, coverage, err: c.error },
                "backfill candidate",
              ),
            onNode: (n, resumed) => process.stdout.write(`${formatNodeLine(n, resumed)}\n`),
          },
          {
            days: a.days,
            minCoverage: a.minCoverage,
            resume: a.resume,
            // pacedFetch already holds every HTTP call (retries included) to ≤10 req/s.
            pauseMs: 0,
            ...(a.nodes ? { nodes: a.nodes } : {}),
            ...(a.maxCandidates === undefined ? {} : { maxCandidatesPerNode: a.maxCandidates }),
          },
        );
        const s = r.combined.summary;
        process.stdout.write(
          `periods ${r.fromPeriod}..${r.toPeriod - 1} from scan ${r.scanId}: ${s.nodes} nodes (${s.ok} ok, ${s.short} short, ${s.failed} failed, ${s.resumed} resumed), ${s.rates} rates, ${s.conflicts} conflicts, ${paced.requests()} requests → ${r.combinedPath}\n`,
        );
        return s.failed > 0 ? 1 : 0;
      } catch (e) {
        if (e instanceof RateBackfillError) {
          process.stderr.write(`backfill-rates: ${e.message}\n`);
          return 75;
        }
        throw e;
      } finally {
        await conn.close();
      }
    }
    case "ledger-costs": {
      const { values } = parseArgs({ args: rest, options: { period: { type: "string" } } });
      if (!config.databaseUrl) {
        process.stderr.write("ledger-costs needs DATABASE_URL\n");
        return 64;
      }
      const period = values.period ? Number(values.period) : periodOf(Date.now() / 1000) - 1;
      const conn = createDb(config.databaseUrl);
      try {
        const r = await queueHcsCost(conn.db, period);
        log[r.result === "conflict" ? "error" : "info"](r, "hcs cost batch");
        return r.result === "conflict" ? 2 : 0;
      } finally {
        await conn.close();
      }
    }
    case "ledger-capital": {
      const [amount, from, tx, ...note] = rest;
      if (!config.databaseUrl || !amount || !/^\d+$/.test(amount) || !from || !tx) {
        process.stderr.write(
          "usage: ledger-capital <tinybar> <from 0.0.x> <tx id 0.0.x-s-n> [note] (needs DATABASE_URL)\n",
        );
        return 64;
      }
      const at = new Date();
      const msg = capitalLedgerMessage(
        BigInt(amount),
        from,
        tx,
        note.join(" "),
        periodOf(at.getTime() / 1000),
        at,
      );
      const conn = createDb(config.databaseUrl);
      try {
        const r = await enqueueLedgerMessage(conn.db, msg.id, encodeLedgerMessage(msg));
        log[r === "conflict" ? "error" : "info"]({ id: msg.id, result: r }, "capital message");
        return r === "conflict" ? 2 : 0;
      } finally {
        await conn.close();
      }
    }
    case "bootstrap": {
      const { values, positionals } = parseArgs({
        args: rest,
        allowPositionals: true,
        options: { "recovery-key": { type: "string" }, execute: { type: "boolean", default: false } },
      });
      const step = positionals[0];
      const { agentAccountId, ledger } = config;
      const operatorFor = operatorSigner(config);
      const ledgerFor = ledgerSigner(config);
      if (!agentAccountId || !operatorFor || !ledgerFor) {
        process.stderr.write(
          `bootstrap needs AGENT_ACCOUNT_ID, ${signerRequirement("operator")} and ${signerRequirement("ledger")}\n`,
        );
        return 64;
      }
      const operator = await operatorFor();
      const ledgerKey = await ledgerFor();
      const spec = { network: ledger.network, accountId: agentAccountId, operator };
      const plan = {
        network: ledger.network,
        account: agentAccountId,
        operatorKey: operator.publicKey,
        signers: { operator: operator.source, ledger: ledgerKey.source },
      };
      switch (step) {
        case "topic": {
          log.info(
            { ...plan, submitKey: ledgerKey.publicKey, adminKey: null, memo: LEDGER_TOPIC_MEMO },
            "ledger topic",
          );
          if (!values.execute) return 0;
          const r = await createLedgerTopic(spec, ledgerKey.publicKey);
          log.info(r, "ledger topic created: set LEDGER_TOPIC_ID, then run bootstrap check-topic");
          return r.status === "SUCCESS" ? 0 : 1;
        }
        case "keylist": {
          const recovery = values["recovery-key"];
          if (!recovery) {
            process.stderr.write(
              "keylist needs --recovery-key <DER public key of the offline recovery key>\n",
            );
            return 64;
          }
          log.info(
            { ...plan, newKey: { threshold: 1, keys: [operator.publicKey, recovery] } },
            "agent key list",
          );
          if (!values.execute) return 0;
          const r = await setAgentKeyList(spec, recovery);
          log.info(r, "agent key updated");
          return r.status === "SUCCESS" ? 0 : 1;
        }
        case "check-topic": {
          if (!ledger.topicId) {
            process.stderr.write("check-topic needs LEDGER_TOPIC_ID\n");
            return 64;
          }
          const mirror =
            ledger.network === "mainnet"
              ? buildMirror(log, config.mirrorSources)
              : new Mirror([publicMirror("testnet")]);
          const r = await checkLedgerTopic(mirror, ledger.topicId, ledgerKey.publicKey);
          log[r.ok ? "info" : "fatal"]({ topicId: ledger.topicId, ...r }, "ledger topic check");
          return r.ok ? 0 : 1;
        }
        default:
          process.stderr.write("bootstrap topic | keylist | check-topic\n");
          return 64;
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
          ...agentHealthDeps(config),
        });
        recordHealth(checks);
        for (const c of checks) {
          log[c.status === "alert" ? "fatal" : "info"](c, c.status === "alert" ? `ALERT: ${c.name}` : c.name);
        }
        return checks.some((c) => c.status === "alert") ? 1 : 0;
      } finally {
        await conn?.close();
      }
    }
    case "daemon": {
      const { values: daemonFlags } = parseArgs({ args: rest, options: { once: { type: "boolean" } } });
      const once = daemonFlags.once === true;
      log.info(
        { archive: config.archiveDir, sources: config.mirrorSources.map((s) => s.name), once },
        "daemon start",
      );
      // The pool stays open for the daemon's lifetime; it is optional until the database is deployed.
      const conn = config.databaseUrl ? createDb(config.databaseUrl) : undefined;
      const writer = conn ? ledgerWriterFor(config, log, conn.db) : undefined;
      log.info({ ledger: writer ? config.ledger.topicId : "off" }, "ledger publishing");
      const mirror = buildMirror(log, config.mirrorSources);
      const execute = process.env["PAYOUT_KEEPER_EXECUTE"] === "1";
      const keeper = conn ? payoutKeeperFor(config, log, conn.db, archive, execute) : undefined;
      log.info({ payoutKeeper: keeper ? (execute ? "execute" : "dry run") : "off" }, "payout keeper");
      try {
        await runDaemon(
          {
            mirror,
            archive,
            ...(conn ? { db: conn.db } : {}),
            ...(writer ? { ledgerPass: writer.pass } : {}),
            jobs: daemonJobs(config, log, archive, mirror, conn?.db, keeper),
          },
          log,
          once ? { maxDays: 0 } : {},
        );
      } finally {
        keeper?.close();
        writer?.close();
        await conn?.close();
      }
      return 0;
    }
    default:
      process.stderr.write(USAGE);
      return command ? 64 : 0;
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main(process.argv.slice(2)).then(
    async (code) => {
      await shutdownTelemetry();
      process.exit(code);
    },
    async (err: unknown) => {
      process.stderr.write(`${err instanceof Error ? (err.stack ?? err.message) : String(err)}\n`);
      await shutdownTelemetry();
      process.exit(1);
    },
  );
}
