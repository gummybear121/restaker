/**
 * The resumable state file of a multi-day testnet test. Plain JSON: amounts are decimal strings and
 * mirror responses are kept as their raw text, so nothing is lost to JSON number precision. Writes are
 * atomic (temp file + rename). The file holds account IDs, transaction IDs and mirror bytes, never a key.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { z } from "zod";
import { TxSummarySchema } from "./tx.ts";

export const MirrorReadSchema = z.object({ url: z.string(), fetchedAt: z.string(), text: z.string() });

/** One transaction the script sent (or is about to send), keyed by its role, e.g. "create:pair". */
export const TxStepSchema = z.object({
  key: z.string(),
  /** Mirror form, 0.0.x-seconds-nanos. */
  txId: z.string(),
  validStart: z.string(),
  validDurationSeconds: z.number(),
  summary: TxSummarySchema,
  /** "pending" until the outcome is known; then the receipt, precheck or mirror result. */
  status: z.string(),
  /** True when the node refused the transaction at precheck: it never reached consensus. */
  precheck: z.boolean().optional(),
  submittedAt: z.string().optional(),
  consensusTimestamp: z.string().optional(),
  /** Raw GET /transactions/{id} text. */
  mirror: MirrorReadSchema.optional(),
  error: z.string().optional(),
});
export type TxStep = z.infer<typeof TxStepSchema>;

/** A labelled mirror read kept as evidence, e.g. an account just before a trigger. */
export const LabelledReadSchema = MirrorReadSchema.extend({ label: z.string() });

export const BaseStateSchema = z.object({
  version: z.literal(1),
  network: z.literal("testnet"),
  funder: z.string(),
  createdAt: z.string(),
  updatedAt: z.string(),
  steps: z.record(z.string(), TxStepSchema),
  /** Attempts that expired without reaching consensus (resolved on a re-run). */
  abandoned: z.array(TxStepSchema),
  reads: z.array(LabelledReadSchema),
  /** Published node rates, "node:period" → tinybar per HBAR, from /network/nodes reads. */
  rates: z.record(z.string(), z.string()),
});
export type BaseState = z.infer<typeof BaseStateSchema>;

export function emptyBase(funder: string, now: Date): BaseState {
  const at = now.toISOString();
  return {
    version: 1,
    network: "testnet",
    funder,
    createdAt: at,
    updatedAt: at,
    steps: {},
    abandoned: [],
    reads: [],
    rates: {},
  };
}

export class StateStore<S extends BaseState> {
  readonly path: string;
  private readonly schema: z.ZodType<S>;

  constructor(path: string, schema: z.ZodType<S>) {
    this.path = path;
    this.schema = schema;
  }

  load(): S | undefined {
    if (!existsSync(this.path)) return undefined;
    return this.schema.parse(JSON.parse(readFileSync(this.path, "utf8")));
  }

  save(state: S, now: Date): void {
    state.updatedAt = now.toISOString();
    const text = `${JSON.stringify(this.schema.parse(state), null, 2)}\n`;
    mkdirSync(dirname(this.path), { recursive: true });
    const tmp = `${this.path}.tmp-${process.pid}`;
    writeFileSync(tmp, text, { mode: 0o600 });
    renameSync(tmp, this.path);
  }
}

export function rateKey(nodeId: number, period: number): string {
  return `${nodeId}:${period}`;
}

/** A completed step: outcome known and not pending. */
export function isFinal(step: TxStep | undefined): step is TxStep {
  return step !== undefined && step.status !== "pending";
}

export function succeeded(step: TxStep | undefined): step is TxStep {
  return step !== undefined && step.status === "SUCCESS";
}

/** Moves a step to `abandoned` (with a new status), so the next run builds a fresh attempt. */
export function abandonStep(state: BaseState, key: string, status?: string): void {
  const step = state.steps[key];
  if (!step) return;
  state.abandoned.push(status === undefined ? step : { ...step, status });
  state.steps = Object.fromEntries(Object.entries(state.steps).filter(([k]) => k !== key));
}

/** A step that failed changed nothing on chain (creates, transfers, updates): it may be retried. */
export function retryIfFailed(state: BaseState, key: string): void {
  const step = state.steps[key];
  if (isFinal(step) && !succeeded(step)) abandonStep(state, key);
}
