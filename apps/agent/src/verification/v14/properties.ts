/**
 * V14: the network-properties file 0.0.121 holds a protobuf ServicesConfigurationList:
 *
 *   message Setting { string name = 1; string value = 2; bytes data = 3; }
 *   message ServicesConfigurationList { repeated Setting nameValue = 1; }
 *
 * Encoded by hand so the harness needs only @hiero-ledger/sdk (the proto package is not a
 * direct dependency). Pure and I/O-free.
 */

export interface Setting {
  name: string;
  value: string;
}

const LEN = 2;
const VARINT = 0;
const I64 = 1;
const I32 = 5;

function varint(n: number): number[] {
  if (!Number.isSafeInteger(n) || n < 0) throw new RangeError(`varint out of range: ${n}`);
  const out: number[] = [];
  let v = n;
  while (v >= 0x80) {
    out.push((v % 0x80) | 0x80);
    v = Math.floor(v / 0x80);
  }
  out.push(v);
  return out;
}

function lengthDelimited(field: number, bytes: Uint8Array): number[] {
  return [...varint((field << 3) | LEN), ...varint(bytes.length), ...bytes];
}

const utf8 = new TextEncoder();
const fromUtf8 = new TextDecoder("utf-8", { fatal: true });

/** ServicesConfigurationList bytes for these settings, in order. */
export function encodeConfigList(settings: readonly Setting[]): Uint8Array {
  const out: number[] = [];
  for (const s of settings) {
    const setting = new Uint8Array([
      ...lengthDelimited(1, utf8.encode(s.name)),
      ...lengthDelimited(2, utf8.encode(s.value)),
    ]);
    out.push(...lengthDelimited(1, setting));
  }
  return new Uint8Array(out);
}

class Reader {
  pos = 0;
  readonly bytes: Uint8Array;
  constructor(bytes: Uint8Array) {
    this.bytes = bytes;
  }
  get done(): boolean {
    return this.pos >= this.bytes.length;
  }
  varint(): number {
    let result = 0;
    let scale = 1;
    for (;;) {
      if (this.pos >= this.bytes.length) throw new Error("truncated varint");
      const b = this.bytes[this.pos++] ?? 0;
      result += (b & 0x7f) * scale;
      if (!Number.isSafeInteger(result)) throw new RangeError("varint too large");
      if (b < 0x80) return result;
      scale *= 0x80;
    }
  }
  take(n: number): Uint8Array {
    if (this.pos + n > this.bytes.length) throw new Error("truncated field");
    const out = this.bytes.subarray(this.pos, this.pos + n);
    this.pos += n;
    return out;
  }
  /** Reads one field; returns its number and, for length-delimited fields, the payload. */
  field(): { field: number; payload?: Uint8Array } {
    const key = this.varint();
    const field = Math.floor(key / 8);
    const wire = key % 8;
    if (wire === LEN) return { field, payload: this.take(this.varint()) };
    if (wire === VARINT) this.varint();
    else if (wire === I64) this.take(8);
    else if (wire === I32) this.take(4);
    else throw new Error(`unsupported wire type ${wire}`);
    return { field };
  }
}

/** Settings in a ServicesConfigurationList. The `data` field and unknown fields are ignored. */
export function decodeConfigList(bytes: Uint8Array): Setting[] {
  const out: Setting[] = [];
  const list = new Reader(bytes);
  while (!list.done) {
    const f = list.field();
    if (f.field !== 1 || !f.payload) continue;
    const r = new Reader(f.payload);
    let name = "";
    let value = "";
    while (!r.done) {
      const g = r.field();
      if (g.field === 1 && g.payload) name = fromUtf8.decode(g.payload);
      else if (g.field === 2 && g.payload) value = fromUtf8.decode(g.payload);
    }
    out.push({ name, value });
  }
  return out;
}

/** Existing settings with each override replacing the same name in place; new names are appended. */
export function mergeSettings(existing: readonly Setting[], overrides: readonly Setting[]): Setting[] {
  const byName = new Map(overrides.map((s) => [s.name, s.value]));
  const merged = existing
    .filter((s, i) => existing.findIndex((t) => t.name === s.name) === i)
    .map((s) => (byName.has(s.name) ? { name: s.name, value: byName.get(s.name) ?? s.value } : s));
  for (const o of overrides) if (!merged.some((s) => s.name === o.name)) merged.push(o);
  return merged;
}

export interface V14PropertyPlan {
  /** staking.periodMins: 1 for the fast-period test. */
  periodMins: number;
  /** staking.maxStake, tinybar: low, so one node is over its cap. */
  maxStake: bigint;
  /** staking.rewardBalanceThreshold, tinybar: low, so a funded 0.0.800 gives b = 1 and R is exact. */
  rewardBalanceThreshold: bigint;
}

/** The 0.0.121 overrides V14 needs (build plan V14 row). startThreshold = 0 activates rewards at once. */
export function v14Settings(plan: V14PropertyPlan): Setting[] {
  if (!Number.isInteger(plan.periodMins) || plan.periodMins < 1)
    throw new RangeError("periodMins must be ≥ 1");
  if (plan.maxStake <= 0n) throw new RangeError("maxStake must be positive");
  if (plan.rewardBalanceThreshold <= 0n) throw new RangeError("rewardBalanceThreshold must be positive");
  return [
    { name: "staking.periodMins", value: String(plan.periodMins) },
    { name: "staking.startThreshold", value: "0" },
    { name: "staking.maxStake", value: plan.maxStake.toString() },
    { name: "staking.rewardBalanceThreshold", value: plan.rewardBalanceThreshold.toString() },
  ];
}

/** Settings from `wanted` that are missing or different in `actual` (read back after the FileUpdate). */
export function missingSettings(actual: readonly Setting[], wanted: readonly Setting[]): Setting[] {
  return wanted.filter((w) => !actual.some((a) => a.name === w.name && a.value === w.value));
}
