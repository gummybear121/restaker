/**
 * Shared command line for v2.ts, v7.ts and v8.ts:
 *   tsx apps/agent/src/verification/v7.ts <stage> [--state FILE] [--out FILE] [--execute] [stage options]
 * Exit codes: 0 done (or evaluate passed); 1 evaluate ran and the pass rule failed; 2 error;
 * 64 usage or env; 65 a precondition is missing (earlier stage, funder balance, state of another funder);
 * 75 too early (the message says when to run again).
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { parseArgs, type ParseArgsConfig } from "node:util";
import type { z } from "zod";
import { testnetChain, type Chain } from "./chain.ts";
import { EnvError, funderFromEnv } from "./env.ts";
import { testnetMirror, type TestnetMirror } from "./mirror.ts";
import { StateStore, type BaseState } from "./state.ts";
import { NotYetError, PreconditionError, Session, type StageContext, type StageReport } from "./steps.ts";

export type StageOptions = Record<string, string | boolean | undefined>;

export interface StageDef<S extends BaseState> {
  run: (s: Session<S>, opts: StageOptions) => Promise<StageReport>;
  /** Sends transactions: --execute needs TESTNET_FUNDER_KEY. */
  sends: boolean;
  /** May start from no state file (the first stage). */
  creates: boolean;
}

export interface TestSpec<S extends BaseState> {
  test: "V2" | "V7" | "V8";
  usage: string;
  schema: z.ZodType<S>;
  init: (funder: string, now: Date, opts: StageOptions) => S;
  stages: Record<string, StageDef<S>>;
  options: NonNullable<ParseArgsConfig["options"]>;
}

export interface CliDeps {
  env: NodeJS.ProcessEnv;
  now: () => Date;
  mirror: () => TestnetMirror;
  chain: () => Chain;
  stdout: (line: string) => void;
  stderr: (line: string) => void;
  sleep: (ms: number) => Promise<void>;
  home: string;
}

export function realCliDeps(): CliDeps {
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

/** Pretty JSON with bigints written as bare integers (re-parses losslessly with parseMirrorJson). */
export function stringifyEvidence(value: unknown): string {
  const marker = "__bigint__";
  const json = JSON.stringify(value, (_k, v: unknown) => (typeof v === "bigint" ? `${marker}${v}` : v), 2);
  return `${json.replace(new RegExp(`"${marker}(-?\\d+)"`, "g"), "$1")}\n`;
}

export function intOption(opts: StageOptions, name: string, fallback: number, min = 0): number {
  const raw = opts[name];
  if (raw === undefined) return fallback;
  const n = Number(raw);
  if (typeof raw !== "string" || !Number.isSafeInteger(n) || n < min)
    throw new EnvError(`--${name} must be an integer ≥ ${min}`);
  return n;
}

export async function runStageCli<S extends BaseState>(
  argv: string[],
  spec: TestSpec<S>,
  deps: CliDeps,
): Promise<number> {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        state: { type: "string" },
        out: { type: "string" },
        execute: { type: "boolean", default: false },
        help: { type: "boolean", default: false },
        ...spec.options,
      },
    });
  } catch (err) {
    deps.stderr(`${String(err)}\n${spec.usage}`);
    return 64;
  }
  const { values, positionals } = parsed;
  const [stageName] = positionals;
  if (values.help) {
    deps.stdout(spec.usage);
    return 0;
  }
  const stage = stageName ? spec.stages[stageName] : undefined;
  if (!stageName || !stage || positionals.length > 1) {
    deps.stderr(spec.usage);
    return 64;
  }
  const execute = values.execute === true;
  const opts = values as StageOptions;
  const statePath = resolve(
    typeof values.state === "string"
      ? values.state
      : join(deps.home, ".restaker", "verification", `${spec.test.toLowerCase()}-testnet-state.json`),
  );

  let funder;
  try {
    funder = funderFromEnv(deps.env, execute && stage.sends);
  } catch (err) {
    deps.stderr(err instanceof Error ? err.message : String(err));
    return 64;
  }

  const store = new StateStore(statePath, spec.schema);
  let state: S;
  try {
    const loaded = store.load();
    if (loaded) {
      state = loaded;
    } else if (stage.creates) {
      state = spec.init(funder.accountId, deps.now(), opts);
    } else {
      deps.stderr(`no state file at ${statePath}: run setup --execute first (or pass --state)`);
      return 65;
    }
  } catch (err) {
    deps.stderr(err instanceof Error ? err.message : String(err));
    return err instanceof EnvError ? 64 : 2;
  }
  if (state.funder !== funder.accountId) {
    deps.stderr(`${statePath} belongs to funder ${state.funder}, not TESTNET_FUNDER_ID=${funder.accountId}`);
    return 65;
  }

  const chain = execute && stage.sends ? deps.chain() : undefined;
  const ctx: StageContext = {
    now: deps.now,
    execute,
    mirror: deps.mirror(),
    chain,
    funder,
    log: deps.stdout,
    sleep: deps.sleep,
  };
  let report: StageReport;
  try {
    report = await stage.run(new Session(ctx, store, state), opts);
  } catch (err) {
    deps.stderr(`${spec.test} ${stageName}: ${err instanceof Error ? err.message : String(err)}`);
    if (err instanceof NotYetError) return 75;
    if (err instanceof PreconditionError) return 65;
    if (err instanceof EnvError) return 64;
    return 2;
  } finally {
    chain?.close();
  }

  if (!execute && stage.sends)
    deps.stdout("DRY RUN: nothing was sent and the state file was not written. Add --execute.");
  for (const l of report.lines) deps.stdout(l);
  if (report.next) deps.stdout(`next: ${report.next}`);
  if (typeof values.out === "string") {
    const out = resolve(values.out);
    mkdirSync(dirname(out), { recursive: true });
    writeFileSync(out, stringifyEvidence({ ...report, stateFile: statePath, funder: funder.accountId }));
    deps.stdout(`evidence → ${out}`);
  }
  return report.passed === false ? 1 : 0;
}
