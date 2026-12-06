/**
 * Key rotation drill on TESTNET (build plan Phase 4, task B2). One run, a few minutes:
 *   1. create a test account whose key is the agent shape, threshold 1 of {operator A, recovery}
 *      (the funder pays);
 *   2. rotate A → B with one CryptoUpdate signed by the recovery key AND key B (@restaker/hedera
 *      signOperatorRotation; the account pays, so the recovery key also covers the payer);
 *   3. read the account on the testnet mirror: the key must now be 1 of {B, recovery} and the account
 *      ID unchanged;
 *   4. send a 1-tinybar transfer from the account signed by A alone (must fail INVALID_SIGNATURE) and
 *      one signed by B alone (must succeed).
 * The verdict is @restaker/hedera evaluateOperatorRotation over those reads and statuses.
 *
 * Usage, from the workspace root:
 *   tsx apps/agent/src/verification/rotation-drill.ts [--execute] [--out FILE]
 *       [--old-kms-key ID] [--new-kms-key ID] [--region R] [--initial-hbar N]
 * Without --execute it is a dry run: it builds and prints every transaction (signed, when the funder key
 * is present) and sends nothing. Env: TESTNET_FUNDER_ID, TESTNET_FUNDER_KEY (DER, testnet only; needed
 * with --execute).
 * Keys: operator A and B are in-memory SDK keys unless --old-kms-key / --new-kms-key name AWS KMS keys
 * (then the drill also proves that KMS key signs the rotation). The recovery key is always an in-memory
 * stand-in here: the real recovery key is offline and is never used on a networked machine. No private
 * key is written anywhere; the evidence holds public keys only.
 * Exit codes: 0 passed (or dry run done); 1 the drill ran and a check failed; 2 error; 64 usage or env.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { KeyList, PrivateKey, PublicKey, Transaction } from "@hiero-ledger/sdk";
import { hbarToTinybar } from "@restaker/core";
import {
  awsKms,
  evaluateOperatorRotation,
  kmsSigner,
  rotationKeys,
  signOperatorRotation,
  type KmsLike,
  type LedgerSigner,
  type RotationVerdict,
  type RotationView,
} from "@restaker/hedera";
import { testnetChain, type Chain, type SubmitOutcome } from "./testnet-staking/chain.ts";
import { stringifyEvidence } from "./testnet-staking/cli.ts";
import { EnvError, funderFromEnv, type Funder } from "./testnet-staking/env.ts";
import { testnetMirror, type MirrorRead, type TestnetMirror } from "./testnet-staking/mirror.ts";
import { submitNodes, type StageContext } from "./testnet-staking/steps.ts";
import {
  createAccount,
  describeTx,
  tinybarTransfer,
  type TxFrame,
  type TxSummary,
} from "./testnet-staking/tx.ts";

export const USAGE = `usage: tsx apps/agent/src/verification/rotation-drill.ts [--execute] [--out FILE]
         [--old-kms-key ID] [--new-kms-key ID] [--region R] [--initial-hbar N]
env: TESTNET_FUNDER_ID, TESTNET_FUNDER_KEY (DER, testnet only; needed with --execute)`;

const CREATE_MAX_FEE = hbarToTinybar(5n);
const PROBE_MAX_FEE = hbarToTinybar(1n);
const DEFAULT_INITIAL_HBAR = 5n;
const MIRROR_POLL_MS = 3_000;
const MIRROR_WAIT_MS = 120_000;
const MEMO = "restaker B2 rotation drill";
/** Account ID used to preview the rotation in a dry run (the real one comes from the create receipt). */
const PREVIEW_ACCOUNT = "0.0.0";

export interface DrillDeps {
  env: NodeJS.ProcessEnv;
  now: () => Date;
  mirror: () => TestnetMirror;
  chain: () => Chain;
  kms: (region: string) => KmsLike;
  /** In-memory testnet keys (operator A and B unless KMS, and the recovery stand-in). */
  generateKey: () => PrivateKey;
  stdout: (line: string) => void;
  stderr: (line: string) => void;
  sleep: (ms: number) => Promise<void>;
}

export function realDrillDeps(): DrillDeps {
  return {
    env: process.env,
    now: () => new Date(),
    mirror: () => testnetMirror(),
    chain: testnetChain,
    kms: (region) => awsKms(region),
    generateKey: () => PrivateKey.generateED25519(),
    stdout: (l) => process.stdout.write(`${l}\n`),
    stderr: (l) => process.stderr.write(`${l}\n`),
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
  };
}

export interface DrillOptions {
  execute: boolean;
  oldKmsKeyId?: string;
  newKmsKeyId?: string;
  region: string;
  initialHbar: bigint;
}

interface NamedSigner extends LedgerSigner {
  source: string;
}

export interface DrillStep {
  step: string;
  summary: TxSummary;
  status?: string;
  reachedConsensus?: boolean;
  /** The record's entity_id (the new account, for the create). */
  entityId?: string;
  mirror?: MirrorRead;
}

export interface DrillReport {
  drill: "B2 operator key rotation";
  network: "testnet";
  executed: boolean;
  ranAt: string;
  funder: string;
  keys: { oldOperator: string; newOperator: string; recovery: string; sources: Record<string, string> };
  account?: string;
  rotation?: RotationView;
  steps: DrillStep[];
  reads: { label: string; read: MirrorRead }[];
  verdict?: RotationVerdict;
  passed?: boolean;
  lines: string[];
}

function localSigner(key: PrivateKey, source: string): NamedSigner {
  return { publicKey: key.publicKey.toStringDer(), sign: async (b) => key.sign(b), source };
}

async function signWithSigners<T extends Transaction>(tx: T, signers: readonly LedgerSigner[]): Promise<T> {
  for (const s of signers) await tx.signWith(PublicKey.fromString(s.publicKey), s.sign);
  return tx;
}

/** Runs the drill. Throws on errors that stop it; a completed run returns its verdict. */
export async function runRotationDrill(opts: DrillOptions, deps: DrillDeps): Promise<DrillReport> {
  const funder: Funder = funderFromEnv(deps.env, opts.execute);
  const lines: string[] = [];
  const log = (l: string) => {
    lines.push(l);
    deps.stdout(l);
  };

  const kms = opts.oldKmsKeyId || opts.newKmsKeyId ? deps.kms(opts.region) : undefined;
  const signer = async (kmsKeyId: string | undefined, label: string): Promise<NamedSigner> => {
    if (kms && kmsKeyId) return { ...(await kmsSigner(kms, kmsKeyId)), source: `kms:${kmsKeyId}` };
    return localSigner(deps.generateKey(), `in-memory testnet key (${label})`);
  };
  const opA = await signer(opts.oldKmsKeyId, "old operator");
  const opB = await signer(opts.newKmsKeyId, "new operator");
  const recovery = localSigner(deps.generateKey(), "in-memory testnet stand-in for the offline recovery key");
  // Refuse equal keys before anything is sent (signOperatorRotation would, but only after the create).
  rotationKeys({
    accountId: PREVIEW_ACCOUNT,
    oldOperatorKey: opA.publicKey,
    newOperatorKey: opB.publicKey,
    recoveryKey: recovery.publicKey,
  });

  const report: DrillReport = {
    drill: "B2 operator key rotation",
    network: "testnet",
    executed: opts.execute,
    ranAt: deps.now().toISOString(),
    funder: funder.accountId,
    keys: {
      oldOperator: opA.publicKey,
      newOperator: opB.publicKey,
      recovery: recovery.publicKey,
      sources: { oldOperator: opA.source, newOperator: opB.source, recovery: recovery.source },
    },
    steps: [],
    reads: [],
    lines,
  };

  const mirror = deps.mirror();
  const chain = opts.execute ? deps.chain() : undefined;
  try {
    const ctx: StageContext = {
      now: deps.now,
      execute: opts.execute,
      mirror,
      chain,
      funder,
      log,
      sleep: deps.sleep,
    };
    const nodeAccountIds = await submitNodes(ctx);
    let offset = 0;
    /** Each transaction gets its own valid start (5 s in the past, 1 ms apart): never a duplicate ID. */
    const frame = (payer: string, maxFeeTinybar: bigint): TxFrame => ({
      payer,
      validStart: new Date(deps.now().getTime() - 5_000 + offset++),
      nodeAccountIds,
      maxFeeTinybar,
      memo: MEMO,
    });
    const rotationSpec = (accountId: string) => ({
      accountId,
      oldOperatorKey: opA.publicKey,
      newOperatorKey: opB.publicKey,
      recoveryKey: recovery.publicKey,
      validStart: new Date(deps.now().getTime() - 5_000 + offset++),
      nodeAccountIds,
      memo: MEMO,
    });

    // 1. The test account, key = threshold 1 of [A, recovery] (the agent's bootstrap shape).
    const agentKey = new KeyList(
      [PublicKey.fromString(opA.publicKey), PublicKey.fromString(recovery.publicKey)],
      1,
    );
    const create = createAccount(frame(funder.accountId, CREATE_MAX_FEE), {
      key: agentKey,
      initialBalanceTinybar: hbarToTinybar(opts.initialHbar),
      accountMemo: MEMO,
    });
    if (funder.key) await create.sign(funder.key);

    if (!opts.execute) {
      const createSummary = describeTx(create);
      report.steps.push({ step: "create", summary: createSummary });
      log(`[dry run] create: ${createSummary.transactionId} key ${createSummary.create?.key ?? "?"}`);
      const preview = await signOperatorRotation(rotationSpec(PREVIEW_ACCOUNT), {
        recovery,
        newOperator: opB,
      });
      report.rotation = preview.view;
      report.steps.push({ step: "rotate", summary: describeTx(Transaction.fromBytes(preview.bytes)) });
      log(
        `[dry run] rotate (preview for account ${PREVIEW_ACCOUNT}): new key ${describeNewKey(preview.view)}`,
      );
      for (const r of preview.view.required)
        log(`[dry run]   ${r.role} ${r.key} satisfied by ${r.satisfiedBy.length} signature(s)`);
      log(
        "[dry run] then: mirror check, a transfer signed by A alone (must fail), one by B alone (must pass)",
      );
      return report;
    }
    if (!chain) throw new Error("--execute without a chain");

    const needed = hbarToTinybar(opts.initialHbar) + CREATE_MAX_FEE;
    const funderRead = await mirror.account(funder.accountId);
    report.reads.push({ label: "funder before", read: funderRead.read });
    if (funderRead.account.balance.balance < needed)
      throw new Error(
        `funder ${funder.accountId} has ${funderRead.account.balance.balance} tinybar; needs ${needed}`,
      );

    const send = async (step: string, tx: Transaction): Promise<DrillStep> => {
      const s: DrillStep = { step, summary: describeTx(tx) };
      report.steps.push(s);
      const outcome: SubmitOutcome = await chain.submit(tx);
      s.status = outcome.status;
      s.reachedConsensus = outcome.reachedConsensus;
      log(
        `${step}: ${s.summary.transactionId} → ${outcome.status}${outcome.reachedConsensus ? "" : " (precheck)"}`,
      );
      if (outcome.reachedConsensus) {
        const found = await poll(deps, () => mirror.transaction(s.summary.transactionId));
        if (found) {
          s.mirror = found.read;
          s.status = found.record.result;
          if (found.record.entity_id) s.entityId = found.record.entity_id;
        } else log(`${step}: record not on the mirror after ${MIRROR_WAIT_MS / 1000} s`);
      }
      return s;
    };

    const created = await send("create", create);
    const account = created.entityId;
    if (created.status !== "SUCCESS" || account === undefined)
      throw new Error(`account create did not succeed (${created.status ?? "no status"}); nothing to rotate`);
    report.account = account;

    // 2. Before: the mirror shows the agent shape.
    const before = await poll(deps, () => mirror.account(account).catch(() => null));
    if (before) report.reads.push({ label: "account before rotation", read: before.read });

    // 3. Rotate A → B, signed by recovery + B.
    const rotation = await signOperatorRotation(rotationSpec(account), { recovery, newOperator: opB });
    report.rotation = rotation.view;
    const rotated = await send("rotate", Transaction.fromBytes(rotation.bytes));

    // 4. After: once the rotation succeeded, wait until the mirror shows a different key (or time out).
    const changed = async () => {
      const a = await mirror.account(account).catch(() => null);
      return a && keyField(a.read.text) !== keyField(before?.read.text) ? a : null;
    };
    const afterRead =
      (rotated.status === "SUCCESS" ? await poll(deps, changed) : null) ??
      (await mirror.account(account).catch(() => null));
    if (afterRead) report.reads.push({ label: "account after rotation", read: afterRead.read });

    // 5. Probes: 1 tinybar from the account back to the funder, signed by one operator key alone.
    const probe = async (step: string, s: LedgerSigner) =>
      send(
        step,
        await signWithSigners(tinybarTransfer(frame(account, PROBE_MAX_FEE), account, funder.accountId), [s]),
      );
    const oldProbe = await probe("probe: transfer signed by old operator A only", opA);
    const newProbe = await probe("probe: transfer signed by new operator B only", opB);

    const verdict = evaluateOperatorRotation({
      accountId: account,
      oldOperatorKey: opA.publicKey,
      newOperatorKey: opB.publicKey,
      recoveryKey: recovery.publicKey,
      ...(before ? { before: before.read.text } : {}),
      ...(afterRead ? { after: afterRead.read.text } : {}),
      ...(rotated.status ? { rotationResult: rotated.status } : {}),
      ...(oldProbe.status ? { oldOperatorProbe: oldProbe.status } : {}),
      ...(newProbe.status ? { newOperatorProbe: newProbe.status } : {}),
    });
    report.verdict = verdict;
    report.passed = verdict.passed;
    for (const c of verdict.checks) log(`${c.ok ? "PASS" : "FAIL"}  ${c.check}: ${c.detail}`);
    log(`B2 rotation drill: ${verdict.passed ? "PASSED" : "FAILED"} (account ${account})`);
    return report;
  } finally {
    chain?.close();
  }
}

function describeNewKey(v: RotationView): string {
  return `threshold ${v.newKey.threshold} of [${v.newKey.keys.join(", ")}]`;
}

/** The raw "key" object of a mirror account JSON, for change detection. */
function keyField(text: string | undefined): string | undefined {
  if (text === undefined) return undefined;
  const m = /"key":(\{[^}]*\})/.exec(text);
  return m?.[1];
}

async function poll<T>(deps: DrillDeps, read: () => Promise<T | null>): Promise<T | null> {
  const deadline = deps.now().getTime() + MIRROR_WAIT_MS;
  for (;;) {
    const v = await read();
    if (v) return v;
    if (deps.now().getTime() >= deadline) return null;
    await deps.sleep(MIRROR_POLL_MS);
  }
}

export async function main(argv: string[], deps: DrillDeps = realDrillDeps()): Promise<number> {
  let values;
  try {
    ({ values } = parseArgs({
      args: argv,
      options: {
        execute: { type: "boolean", default: false },
        out: { type: "string" },
        "old-kms-key": { type: "string" },
        "new-kms-key": { type: "string" },
        region: { type: "string" },
        "initial-hbar": { type: "string" },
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
  const initial = values["initial-hbar"] ?? String(DEFAULT_INITIAL_HBAR);
  if (!/^[1-9]\d{0,2}$/.test(initial)) {
    deps.stderr(`--initial-hbar must be a whole number from 1 to 999\n${USAGE}`);
    return 64;
  }
  const opts: DrillOptions = {
    execute: values.execute === true,
    region: values.region ?? deps.env["AWS_REGION"] ?? "us-east-1",
    initialHbar: BigInt(initial),
    ...(values["old-kms-key"] ? { oldKmsKeyId: values["old-kms-key"] } : {}),
    ...(values["new-kms-key"] ? { newKmsKeyId: values["new-kms-key"] } : {}),
  };

  let report: DrillReport;
  try {
    report = await runRotationDrill(opts, deps);
  } catch (err) {
    deps.stderr(`rotation drill: ${err instanceof Error ? err.message : String(err)}`);
    return err instanceof EnvError ? 64 : 2;
  }
  if (!opts.execute) deps.stdout("DRY RUN: nothing was sent. Add --execute.");
  if (values.out) {
    const out = resolve(values.out);
    mkdirSync(dirname(out), { recursive: true });
    writeFileSync(out, stringifyEvidence(report));
    deps.stdout(`evidence → ${out}`);
  }
  return report.passed === false ? 1 : 0;
}

const entry = process.argv[1];
if (entry !== undefined && import.meta.url === pathToFileURL(resolve(entry)).href) {
  process.exitCode = await main(process.argv.slice(2));
}
