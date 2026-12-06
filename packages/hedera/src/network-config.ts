import { sha256 } from "@noble/hashes/sha2.js";
import { AccountId, Client, FileContentsQuery, Hbar, PublicKey } from "@hiero-ledger/sdk";
import type { StakingConfig } from "@restaker/core";
import { z } from "zod";
import { mirrorTransactionId, type LedgerSigner } from "./tx/ledger-message.ts";

/**
 * Gating test V9 (build plan Section 5, Phase 1): read the network's application-properties overrides
 * (file 0.0.121) with a paid FileContentsQuery, parse them, and compare the staking properties with
 * the engine's config.
 *
 * The file is a protobuf `ServicesConfigurationList { repeated Setting nameValue = 1; }` with
 * `Setting { string name = 1; string value = 2; bytes data = 3; }` (basic_types.proto). It holds only
 * the overrides: a property absent from the file runs at the consensus node's compiled default.
 *
 * The decoder is a small strict wire-format reader rather than @hiero-ledger/proto, which is only a
 * dev dependency of this package; the tests cross-check it against the proto package's encoder.
 */
export const APPLICATION_PROPERTIES_FILE_ID = "0.0.121";

/** Generous ceiling for the query payment: the FileGetContents fee is far below 0.1 HBAR. */
export const DEFAULT_MAX_QUERY_PAYMENT: bigint = 10_000_000n;

export class NetworkConfigParseError extends Error {
  override name = "NetworkConfigParseError";
}

// ---------------------------------------------------------------------------------------------
// Wire decoding

export interface ConfigSetting {
  name: string;
  value: string;
  /** Setting.data as hex, only when present and non-empty. */
  dataHex?: string;
}

interface Reader {
  buf: Uint8Array;
  pos: number;
  end: number;
}

const fail = (msg: string): never => {
  throw new NetworkConfigParseError(msg);
};

/** Reads a varint. Values of 2^49 and above come back as Infinity (only skipped fields carry them). */
function varint(r: Reader): number {
  let result = 0;
  for (let i = 0; i < 10; i++) {
    if (r.pos >= r.end) fail(`truncated varint at byte ${r.pos}`);
    const b = r.buf[r.pos++] ?? 0;
    if (i < 7) result += (b & 0x7f) * 2 ** (7 * i);
    else if ((b & 0x7f) !== 0) result = Infinity;
    if ((b & 0x80) === 0) return result;
  }
  return fail(`varint longer than 10 bytes at byte ${r.pos}`);
}

/** A tag or a length: must fit in 32 bits. */
function varint32(r: Reader, what: string): number {
  const at = r.pos;
  const v = varint(r);
  if (v > 0xffffffff) fail(`${what} at byte ${at} does not fit in 32 bits`);
  return v;
}

function skip(r: Reader, n: number): void {
  if (n > r.end - r.pos) fail(`field runs past the end (need ${n} bytes at ${r.pos}, have ${r.end - r.pos})`);
  r.pos += n;
}

/** Reads one tag; returns field number and wire type. */
function tag(r: Reader): { field: number; wire: number } {
  const t = varint32(r, "tag");
  const field = Math.floor(t / 8);
  const wire = t % 8;
  if (field === 0) fail(`field number 0 at byte ${r.pos}`);
  return { field, wire };
}

function lengthDelimited(r: Reader): Reader {
  const n = varint32(r, "length");
  const start = r.pos;
  skip(r, n);
  return { buf: r.buf, pos: start, end: start + n };
}

/** Skips an unknown field (forward compatibility); groups and invalid wire types are rejected. */
function skipField(r: Reader, wire: number): void {
  switch (wire) {
    case 0:
      varint(r);
      return;
    case 1:
      skip(r, 8);
      return;
    case 2:
      lengthDelimited(r);
      return;
    case 5:
      skip(r, 4);
      return;
    default:
      fail(`unsupported wire type ${wire} at byte ${r.pos}`);
  }
}

const utf8 = new TextDecoder("utf-8", { fatal: true });

function str(r: Reader, what: string): string {
  const sub = lengthDelimited(r);
  try {
    return utf8.decode(sub.buf.subarray(sub.pos, sub.end));
  } catch {
    return fail(`${what} is not valid UTF-8`);
  }
}

function expectWire(wire: number, want: number, what: string): void {
  if (wire !== want) fail(`${what} has wire type ${wire}, expected ${want}`);
}

function decodeSetting(r: Reader, index: number): ConfigSetting {
  let name = "";
  let value = "";
  let data: Uint8Array = new Uint8Array();
  while (r.pos < r.end) {
    const { field, wire } = tag(r);
    if (field === 1) {
      expectWire(wire, 2, `setting #${index} name`);
      name = str(r, `setting #${index} name`);
    } else if (field === 2) {
      expectWire(wire, 2, `setting #${index} value`);
      value = str(r, `setting #${index} value`);
    } else if (field === 3) {
      expectWire(wire, 2, `setting #${index} data`);
      const sub = lengthDelimited(r);
      data = sub.buf.subarray(sub.pos, sub.end);
    } else skipField(r, wire);
  }
  if (name === "") fail(`setting #${index} has no name`);
  return { name, value, ...(data.length > 0 ? { dataHex: Buffer.from(data).toString("hex") } : {}) };
}

/** Decodes ServicesConfigurationList bytes into its settings, in file order. Strict: throws on any malformation. */
export function parseServicesConfigurationList(bytes: Uint8Array): ConfigSetting[] {
  const r: Reader = { buf: bytes, pos: 0, end: bytes.length };
  const out: ConfigSetting[] = [];
  while (r.pos < r.end) {
    const { field, wire } = tag(r);
    if (field === 1) {
      expectWire(wire, 2, "nameValue");
      out.push(decodeSetting(lengthDelimited(r), out.length));
    } else skipField(r, wire);
  }
  return out;
}

export interface SettingsMap {
  /** name → value, sorted by name. A repeated name keeps its last value. */
  settings: Record<string, string>;
  /** Names that appear more than once in the file, sorted. */
  duplicates: string[];
  /** name → Setting.data hex, for the rare settings that carry data. */
  data: Record<string, string>;
}

export function settingsMap(list: readonly ConfigSetting[]): SettingsMap {
  const values = new Map<string, string>();
  const data = new Map<string, string>();
  const dup = new Set<string>();
  for (const s of list) {
    if (values.has(s.name)) dup.add(s.name);
    values.set(s.name, s.value);
    if (s.dataHex) data.set(s.name, s.dataHex);
    else data.delete(s.name);
  }
  const sorted = (m: Map<string, string>) =>
    Object.fromEntries([...m.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
  return { settings: sorted(values), duplicates: [...dup].sort(), data: sorted(data) };
}

// ---------------------------------------------------------------------------------------------
// Extraction

/** Prefixes V9 records. Every setting under them is kept raw; the known ones are also typed. */
export const NETWORK_CONFIG_PREFIXES = ["staking.", "scheduling.", "atomicBatch.", "hooks."] as const;

const longStr = z
  .string()
  .trim()
  .regex(/^-?\d+$/, "expected a decimal integer")
  .transform((v) => BigInt(v));
const intStr = longStr
  .refine((v) => v >= BigInt(Number.MIN_SAFE_INTEGER) && v <= BigInt(Number.MAX_SAFE_INTEGER), {
    message: "integer out of range",
  })
  .transform((v) => Number(v));
const boolStr = z
  .string()
  .trim()
  .regex(/^(true|false)$/i, "expected true or false")
  .transform((v) => v.toLowerCase() === "true");
const listStr = z.string().transform((v) =>
  v
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s.length > 0),
);

/** Property name → typed parser, for the keys Restaker depends on. */
const TypedSchema = z.object({
  "staking.periodMins": intStr.optional(),
  "staking.rewardHistory.numStoredPeriods": intStr.optional(),
  "staking.perHbarRewardRate": longStr.optional(),
  "staking.startThreshold": longStr.optional(),
  "staking.rewardBalanceThreshold": longStr.optional(),
  "staking.maxStakeRewarded": longStr.optional(),
  "staking.minStake": longStr.optional(),
  "staking.maxStake": longStr.optional(),
  "staking.requireMinStakeToReward": boolStr.optional(),
  "staking.isEnabled": boolStr.optional(),
  "staking.fees.nodeRewardPercentage": intStr.optional(),
  "staking.fees.stakingRewardPercentage": intStr.optional(),
  "staking.sumOfConsensusWeights": intStr.optional(),
  "scheduling.whitelist": listStr.optional(),
  "scheduling.maxExpirationFutureSeconds": intStr.optional(),
  "scheduling.longTermEnabled": boolStr.optional(),
  "atomicBatch.isEnabled": boolStr.optional(),
  "atomicBatch.maxNumberOfTransactions": intStr.optional(),
  "hooks.hooksEnabled": boolStr.optional(),
});

/** Engine field → network property name. */
export const ENGINE_PROPERTY: Readonly<Record<keyof StakingConfig, string>> = Object.freeze({
  periodMins: "staking.periodMins",
  numStoredPeriods: "staking.rewardHistory.numStoredPeriods",
  perHbarRewardRate: "staking.perHbarRewardRate",
  startThreshold: "staking.startThreshold",
  rewardBalanceThreshold: "staking.rewardBalanceThreshold",
  maxStakeRewarded: "staking.maxStakeRewarded",
  minStake: "staking.minStake",
  maxStake: "staking.maxStake",
  requireMinStakeToReward: "staking.requireMinStakeToReward",
});

/** Typed V9 values. A missing field means the file does not override that property. */
export interface NetworkConfigValues {
  /** Every setting under NETWORK_CONFIG_PREFIXES, raw, sorted by name. */
  raw: Record<string, string>;
  staking: Partial<StakingConfig> & {
    isEnabled?: boolean;
    feesNodeRewardPercentage?: number;
    feesStakingRewardPercentage?: number;
    sumOfConsensusWeights?: number;
  };
  scheduling: { whitelist?: string[]; maxExpirationFutureSeconds?: number; longTermEnabled?: boolean };
  atomicBatch: { isEnabled?: boolean; maxNumberOfTransactions?: number };
  hooks: { hooksEnabled?: boolean };
}

/** Drops undefined members, so optional fields stay absent (exactOptionalPropertyTypes). */
function present<T extends Record<string, unknown>>(o: T): { [K in keyof T]?: Exclude<T[K], undefined> } {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as {
    [K in keyof T]?: Exclude<T[K], undefined>;
  };
}

/**
 * Picks the V9 properties out of the file's settings and types them. Throws NetworkConfigParseError if a
 * known property has a value of the wrong shape (V9 must fail loudly, not guess).
 */
export function extractNetworkConfig(settings: Readonly<Record<string, string>>): NetworkConfigValues {
  const raw = Object.fromEntries(
    Object.entries(settings)
      .filter(([k]) => NETWORK_CONFIG_PREFIXES.some((p) => k.startsWith(p)))
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
  );
  const parsed = TypedSchema.safeParse(raw);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ");
    throw new NetworkConfigParseError(`bad property value: ${issues}`);
  }
  const t = parsed.data;
  return {
    raw,
    staking: present({
      periodMins: t["staking.periodMins"],
      numStoredPeriods: t["staking.rewardHistory.numStoredPeriods"],
      perHbarRewardRate: t["staking.perHbarRewardRate"],
      startThreshold: t["staking.startThreshold"],
      rewardBalanceThreshold: t["staking.rewardBalanceThreshold"],
      maxStakeRewarded: t["staking.maxStakeRewarded"],
      minStake: t["staking.minStake"],
      maxStake: t["staking.maxStake"],
      requireMinStakeToReward: t["staking.requireMinStakeToReward"],
      isEnabled: t["staking.isEnabled"],
      feesNodeRewardPercentage: t["staking.fees.nodeRewardPercentage"],
      feesStakingRewardPercentage: t["staking.fees.stakingRewardPercentage"],
      sumOfConsensusWeights: t["staking.sumOfConsensusWeights"],
    }),
    scheduling: present({
      whitelist: t["scheduling.whitelist"],
      maxExpirationFutureSeconds: t["scheduling.maxExpirationFutureSeconds"],
      longTermEnabled: t["scheduling.longTermEnabled"],
    }),
    atomicBatch: present({
      isEnabled: t["atomicBatch.isEnabled"],
      maxNumberOfTransactions: t["atomicBatch.maxNumberOfTransactions"],
    }),
    hooks: present({ hooksEnabled: t["hooks.hooksEnabled"] }),
  };
}

export interface ParsedNetworkConfigFile {
  /** sha256 of the file bytes, lowercase hex. */
  sha256: string;
  settingCount: number;
  settings: Record<string, string>;
  duplicates: string[];
  data: Record<string, string>;
  values: NetworkConfigValues;
}

/** Bytes of file 0.0.121 → every setting plus the typed V9 values. */
export function parseNetworkConfigFile(bytes: Uint8Array): ParsedNetworkConfigFile {
  const list = parseServicesConfigurationList(bytes);
  const map = settingsMap(list);
  return {
    sha256: Buffer.from(sha256(bytes)).toString("hex"),
    settingCount: list.length,
    ...map,
    values: extractNetworkConfig(map.settings),
  };
}

// ---------------------------------------------------------------------------------------------
// Comparison with the engine

export interface EngineComparisonRow {
  field: keyof StakingConfig;
  property: string;
  engine: string;
  /** The file's value, or null when the file does not override the property. */
  network: string | null;
  /**
   * "not-overridden": the node runs its compiled default, which the engine's defaults were taken from
   * (StakingConfig.java at a pinned commit), so it is not a difference.
   */
  status: "equal" | "differs" | "not-overridden";
}

export interface EngineComparison {
  rows: EngineComparisonRow[];
  /** Every row whose network value differs from the engine. */
  differences: EngineComparisonRow[];
  notOverridden: (keyof StakingConfig)[];
  equal: boolean;
}

/** Compares every engine staking field with the file's override, if any. Pure. */
export function compareWithEngine(
  values: NetworkConfigValues,
  engine: Readonly<StakingConfig>,
): EngineComparison {
  const rows: EngineComparisonRow[] = [];
  for (const field of Object.keys(ENGINE_PROPERTY) as (keyof StakingConfig)[]) {
    const network = values.staking[field];
    const e = String(engine[field]);
    const n = network === undefined ? null : String(network);
    rows.push({
      field,
      property: ENGINE_PROPERTY[field],
      engine: e,
      network: n,
      status: n === null ? "not-overridden" : n === e ? "equal" : "differs",
    });
  }
  const differences = rows.filter((r) => r.status === "differs");
  return {
    rows,
    differences,
    notOverridden: rows.filter((r) => r.status === "not-overridden").map((r) => r.field),
    equal: differences.length === 0,
  };
}

/** The V9 fallback: the engine config with every override from the file applied. */
export function effectiveStakingConfig(
  values: NetworkConfigValues,
  engine: Readonly<StakingConfig>,
): StakingConfig {
  const s = values.staking;
  return {
    periodMins: s.periodMins ?? engine.periodMins,
    numStoredPeriods: s.numStoredPeriods ?? engine.numStoredPeriods,
    perHbarRewardRate: s.perHbarRewardRate ?? engine.perHbarRewardRate,
    startThreshold: s.startThreshold ?? engine.startThreshold,
    rewardBalanceThreshold: s.rewardBalanceThreshold ?? engine.rewardBalanceThreshold,
    maxStakeRewarded: s.maxStakeRewarded ?? engine.maxStakeRewarded,
    minStake: s.minStake ?? engine.minStake,
    maxStake: s.maxStake ?? engine.maxStake,
    requireMinStakeToReward: s.requireMinStakeToReward ?? engine.requireMinStakeToReward,
  };
}

// ---------------------------------------------------------------------------------------------
// The paid query

/** The FileContentsQuery for a system file (default 0.0.121). Payment is set by the caller. */
export function fileContentsQuery(fileId: string = APPLICATION_PROPERTIES_FILE_ID): FileContentsQuery {
  return new FileContentsQuery().setFileId(fileId);
}

/** A paid file read. The SDK implementation signs payments with a LedgerSigner (KMS in production). */
export interface PaidFileReader {
  /** The cost the node quotes (a free COST_ANSWER query, padded ×1.1 by the SDK), tinybar. */
  cost(fileId: string): Promise<bigint>;
  /** The paid query, paying exactly `payment` tinybar. */
  contents(fileId: string, payment: bigint): Promise<{ bytes: Uint8Array; paymentTx: string | null }>;
  close(): void;
}

export interface PayerSpec {
  network: "mainnet" | "testnet";
  /** The paying account (the agent account). */
  accountId: string;
  /** Its operator key; the query payment transaction is signed through `sign`. */
  operator: LedgerSigner;
  /** Optional node accounts to query, e.g. ["0.0.3"]; fewer nodes means fewer payment signatures. */
  nodeAccountIds?: string[];
}

export function sdkFileReader(spec: PayerSpec): PaidFileReader {
  const client = (spec.network === "mainnet" ? Client.forMainnet() : Client.forTestnet()).setOperatorWith(
    spec.accountId,
    PublicKey.fromString(spec.operator.publicKey),
    spec.operator.sign,
  );
  const query = (fileId: string) => {
    const q = fileContentsQuery(fileId);
    if (spec.nodeAccountIds?.length)
      q.setNodeAccountIds(spec.nodeAccountIds.map((n) => AccountId.fromString(n)));
    return q;
  };
  return {
    async cost(fileId) {
      const c = await query(fileId).getCost(client);
      return BigInt(c.toTinybars().toString());
    },
    async contents(fileId, payment) {
      const amount = Hbar.fromTinybars(payment.toString());
      const q = query(fileId).setQueryPayment(amount).setMaxQueryPayment(amount);
      const bytes = await q.execute(client);
      const id = q.paymentTransactionId;
      return { bytes, paymentTx: id ? mirrorTransactionId(id) : null };
    },
    close: () => client.close(),
  };
}

export interface NetworkConfigRead {
  fileId: string;
  /** Tinybar paid for the query (the quoted cost). */
  payment: bigint;
  paymentTx: string | null;
  bytes: Uint8Array;
}

export class QueryCostExceededError extends Error {
  override name = "QueryCostExceededError";
}

/** Quotes the cost, refuses anything above `maxPayment`, then reads the file paying exactly the quote. */
export async function readNetworkConfigFile(
  reader: PaidFileReader,
  opts: { fileId?: string; maxPayment?: bigint } = {},
): Promise<NetworkConfigRead> {
  const fileId = opts.fileId ?? APPLICATION_PROPERTIES_FILE_ID;
  const max = opts.maxPayment ?? DEFAULT_MAX_QUERY_PAYMENT;
  const payment = await reader.cost(fileId);
  if (payment <= 0n) throw new Error(`node quoted a non-positive cost (${payment}) for ${fileId}`);
  if (payment > max)
    throw new QueryCostExceededError(
      `query for ${fileId} costs ${payment} tinybar, above the ${max} tinybar limit`,
    );
  const { bytes, paymentTx } = await reader.contents(fileId, payment);
  return { fileId, payment, paymentTx, bytes };
}
