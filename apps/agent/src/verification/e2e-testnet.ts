/**
 * Phase 2 testnet end-to-end (build plan Section 5, Phase 2 test plan): propose → bytes → wallet sign
 * → reconcile → trigger → assess → pull → HCS, one command, meant to run nightly. Steps and checks:
 * e2e/run.ts. Run from the workspace root:
 *   tsx apps/agent/src/verification/e2e-testnet.ts [--execute] [--out FILE] [--run-id ID] [--state FILE]
 *       [--from-node N] [--holder-hbar H] [--allowance-tinybar T] [--topic 0.0.x]
 * Env: TESTNET_FUNDER_ID, TESTNET_FUNDER_KEY (DER, testnet only; the key is needed with --execute).
 * Without --execute it is a dry run against the live testnet mirror (read-only GETs): every
 * transaction is built, signed (with stand-in keys when TESTNET_FUNDER_KEY is absent) and printed;
 * nothing is sent and no state is written.
 *
 * Resumable: the state file (default ~/.restaker/verification/e2e-testnet-<run id>.json, run id =
 * the UTC date) records each transaction before it is sent; re-running the same command resolves
 * pending transactions from the mirror and continues. Nothing is ever sent twice. The holder's private
 * key is never stored: it is derived from the funder key and the run ID on every run.
 *
 * Exit codes: 0 every step passed (or dry run done); 1 a check failed (final, recorded); 2 error;
 * 64 usage or env; 65 a precondition is missing (funder balance, another funder's state, expired
 * proposal); 75 too early or still in flight (the message says when to run again).
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { PrivateKey } from "@hiero-ledger/sdk";
import { testnetChain, type Chain } from "./testnet-staking/chain.ts";
import { stringifyEvidence } from "./testnet-staking/cli.ts";
import { EnvError, funderFromEnv } from "./testnet-staking/env.ts";
import { testnetMirror, type TestnetMirror } from "./testnet-staking/mirror.ts";
import { StateStore } from "./testnet-staking/state.ts";
import {
  NotYetError,
  PreconditionError,
  Session,
  submitNodes,
  type StageContext,
} from "./testnet-staking/steps.ts";
import {
  STEPS,
  STEP_NAMES,
  StepFailed,
  holderKeyFor,
  localSigner,
  type RunContext,
  type StepReport,
} from "./e2e/run.ts";
import { E2EStateSchema, RUN_ID, initE2E, type E2EState } from "./e2e/state.ts";

export const USAGE = `Phase 2 testnet end-to-end: propose → bytes → wallet sign → reconcile → trigger → assess → pull → HCS
usage: tsx apps/agent/src/verification/e2e-testnet.ts [--execute] [--out FILE] [--run-id ID] [--state FILE]
         [--from-node N (default 0)] [--holder-hbar H (default 10)] [--allowance-tinybar T (default 100000000)]
         [--topic 0.0.x (default: create a topic for the run)]
env: TESTNET_FUNDER_ID; with --execute also TESTNET_FUNDER_KEY (DER, testnet only)
without --execute: reads the testnet mirror, builds and prints every transaction, sends nothing, writes no state
re-run the same command to resume; a run id is the UTC date (YYYYMMDD) unless --run-id is given`;

export interface E2EDeps {
  env: NodeJS.ProcessEnv;
  now: () => Date;
  mirror: () => TestnetMirror;
  chain: () => Chain;
  stdout: (line: string) => void;
  stderr: (line: string) => void;
  sleep: (ms: number) => Promise<void>;
  home: string;
  /** How long to wait for the mirror after each send (ms). Default 120 s. */
  mirrorWaitMs?: number;
}

export function realE2EDeps(): E2EDeps {
  return {
    env: process.env,
    now: () => new Date(),
    mirror: () => testnetMirror(),
    chain: testnetChain,
    stdout: (l) => process.stdout.write(`${l}\n`),
    stderr: (l) => process.stderr.write(`${l}\n`),
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    home: homedir(),
  };
}

export type Verdict = "PASS" | "FAIL" | "INCOMPLETE" | "DRY RUN";

export interface E2EReport {
  test: "Phase 2 testnet end-to-end";
  network: "testnet";
  runId: string;
  executed: boolean;
  ranAt: string;
  funder: string;
  holder?: string;
  topic?: string;
  stateFile: string;
  steps: StepReport[];
  /** Steps not reached in this run (after a failure or an interruption). */
  notReached: string[];
  failure?: { step: string; reason: string };
  error?: string;
  verdict: Verdict;
}

export function exitCodeFor(err: unknown): number {
  if (err instanceof NotYetError) return 75;
  if (err instanceof PreconditionError) return 65;
  if (err instanceof EnvError) return 64;
  return 2;
}

function defaultRunId(now: Date): string {
  return now.toISOString().slice(0, 10).replaceAll("-", "");
}

function intArg(raw: string | undefined, name: string, fallback: bigint, min: bigint): bigint {
  if (raw === undefined) return fallback;
  if (!/^\d{1,15}$/.test(raw) || BigInt(raw) < min)
    throw new EnvError(`--${name} must be an integer ≥ ${min}`);
  return BigInt(raw);
}

export async function main(argv: string[], deps: E2EDeps = realE2EDeps()): Promise<number> {
  let values;
  try {
    ({ values } = parseArgs({
      args: argv,
      options: {
        execute: { type: "boolean", default: false },
        out: { type: "string" },
        state: { type: "string" },
        "run-id": { type: "string" },
        "from-node": { type: "string" },
        "holder-hbar": { type: "string" },
        "allowance-tinybar": { type: "string" },
        topic: { type: "string" },
        help: { type: "boolean", default: false },
      },
    }));
  } catch (err) {
    deps.stderr(`${String(err)}\n${USAGE}`);
    return 64;
  }
  if (values.help) {
    deps.stdout(USAGE);
    return 0;
  }
  const execute = values.execute === true;
  const runId = values["run-id"] ?? defaultRunId(deps.now());
  let holderHbar: bigint;
  let allowanceCap: bigint;
  let fromNode: number;
  try {
    if (!RUN_ID.test(runId)) throw new EnvError("--run-id must be 1–32 of A-Z a-z 0-9 _ -");
    if (values.topic !== undefined && !/^0\.0\.\d+$/.test(values.topic))
      throw new EnvError("--topic must be a 0.0.x topic ID");
    holderHbar = intArg(values["holder-hbar"], "holder-hbar", 10n, 7n);
    allowanceCap = intArg(values["allowance-tinybar"], "allowance-tinybar", 100_000_000n, 1n);
    fromNode = Number(intArg(values["from-node"], "from-node", 0n, 0n));
  } catch (err) {
    deps.stderr(`${err instanceof Error ? err.message : String(err)}\n${USAGE}`);
    return 64;
  }

  let funder;
  try {
    funder = funderFromEnv(deps.env, execute);
  } catch (err) {
    deps.stderr(err instanceof Error ? err.message : String(err));
    return 64;
  }

  const statePath = resolve(
    values.state ?? join(deps.home, ".restaker", "verification", `e2e-testnet-${runId}.json`),
  );
  const store = new StateStore(statePath, E2EStateSchema);
  let state: E2EState;
  try {
    state =
      store.load() ??
      initE2E(funder.accountId, deps.now(), {
        runId,
        holderHbar,
        allowanceCapTinybar: allowanceCap,
        fromNode,
        ...(values.topic ? { topic: values.topic } : {}),
      });
  } catch (err) {
    deps.stderr(`${statePath}: ${err instanceof Error ? err.message : String(err)}`);
    return 2;
  }
  if (state.funder !== funder.accountId) {
    deps.stderr(`${statePath} belongs to funder ${state.funder}, not TESTNET_FUNDER_ID=${funder.accountId}`);
    return 65;
  }

  const chain = execute ? deps.chain() : undefined;
  const ctx: StageContext = {
    now: deps.now,
    execute,
    mirror: deps.mirror(),
    chain,
    funder,
    log: deps.stdout,
    sleep: deps.sleep,
    ...(deps.mirrorWaitMs !== undefined ? { mirrorWaitMs: deps.mirrorWaitMs } : {}),
  };
  const s = new Session(ctx, store, state);
  const report: E2EReport = {
    test: "Phase 2 testnet end-to-end",
    network: "testnet",
    runId: state.runId,
    executed: execute,
    ranAt: deps.now().toISOString(),
    funder: funder.accountId,
    stateFile: statePath,
    steps: [],
    notReached: [],
    verdict: execute ? "INCOMPLETE" : "DRY RUN",
  };
  let exit: number;
  try {
    exit = await runSteps(s, report, funder.key ?? PrivateKey.generateED25519());
  } catch (err) {
    deps.stderr(`e2e: ${err instanceof Error ? err.message : String(err)}`);
    report.error = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
    exit = exitCodeFor(err);
  } finally {
    chain?.close();
  }
  if (state.holder) report.holder = state.holder;
  if (state.topic) report.topic = state.topic;
  report.notReached = STEP_NAMES.filter((n) => !report.steps.some((r) => r.step === n));

  if (!execute) deps.stdout("DRY RUN: nothing was sent and the state file was not written. Add --execute.");
  for (const r of report.steps) {
    deps.stdout(`${r.status.toUpperCase().padEnd(7)} ${r.step}`);
    for (const l of r.lines) deps.stdout(`        ${l}`);
    for (const t of r.txs) deps.stdout(`        ${t.key}: ${t.transactionId} ${t.status} ${t.mirrorUrl}`);
  }
  deps.stdout(
    `verdict: ${report.verdict}${report.failure ? ` (${report.failure.step}: ${report.failure.reason})` : ""}`,
  );
  if (values.out !== undefined) {
    const out = resolve(values.out);
    mkdirSync(dirname(out), { recursive: true });
    writeFileSync(out, stringifyEvidence(report));
    deps.stdout(`evidence → ${out}`);
  }
  return exit;
}

/** Runs the steps in order; returns the exit code for a completed or failed run, throws otherwise. */
async function runSteps(s: Session<E2EState>, report: E2EReport, funderKey: PrivateKey): Promise<number> {
  const st = s.state;
  if (st.failure) {
    report.failure = st.failure;
    report.verdict = "FAIL";
    s.ctx.log(`this run already failed at ${st.failure.step}: ${st.failure.reason} (start a new --run-id)`);
    return 1;
  }
  const holderKey = holderKeyFor(s.ctx.funder, st.runId);
  const holderPk = holderKey.publicKey.toStringDer();
  if (st.holderPublicKey && s.ctx.funder.key && st.holderPublicKey !== holderPk)
    throw new PreconditionError(
      `the derived holder key does not match ${st.holder}'s (${st.holderPublicKey}): is this the same TESTNET_FUNDER_KEY?`,
    );
  const c: RunContext = {
    s,
    funderSigner: localSigner(funderKey),
    holderKey,
    nodes: await submitNodes(s.ctx),
    preview: {},
  };
  for (const name of STEP_NAMES) {
    try {
      report.steps.push(await STEPS[name](c));
    } catch (err) {
      if (!(err instanceof StepFailed)) throw err;
      st.failure = { step: err.step, reason: err.message };
      s.save();
      report.steps.push({ step: err.step, status: "fail", txs: err.txs, lines: [err.message] });
      report.failure = st.failure;
      report.verdict = "FAIL";
      return 1;
    }
  }
  if (s.ctx.execute) {
    st.completedAt ??= s.ctx.now().toISOString();
    s.save();
    report.verdict = "PASS";
  }
  return 0;
}

const entry = process.argv[1];
if (entry !== undefined && import.meta.url === pathToFileURL(resolve(entry)).href) {
  process.exitCode = await main(process.argv.slice(2));
}
