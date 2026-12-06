import type { LedgerMessage } from "./messages.ts";

/**
 * Merkle roots for the `decision_set` ledger message (build plan Section 4.3). When a day has more
 * than about 50 proposals, one `decision_set` message carries the root of the day's decisions instead
 * of one `decision` message each; the decisions themselves are served off-chain with a proof, so
 * anyone can check that a given decision was in the published set.
 *
 * Definition (v1), so any third party can recompute it with standard tools:
 * - A decision record is the `decision` ledger message (exactly as `decisionLedgerMessage` builds it)
 *   without its `ts` field, so re-running the allocator for the same day yields the same leaves.
 * - Leaf = SHA-256 of the record's canonical JSON: object keys sorted by UTF-16 code unit, no
 *   whitespace, values as JSON.stringify writes them, UTF-8 encoded.
 * - Leaves are ordered by the decision `id` (ascending, by UTF-16 code unit). Ids must be unique.
 * - Parent = SHA-256 of the 64 bytes left_digest || right_digest (raw digests, not hex text).
 * - On a level with an odd number of nodes, the last node is paired with itself.
 * - A single leaf is its own root. An empty set has no root.
 * - Digests are written as lowercase hex.
 * Because duplicating the last node lets a list with a repeated tail produce the same root, the
 * builder refuses duplicate ids and the message publishes `count`; a verifier checks both.
 *
 * Pure: SHA-256 comes from the Web Crypto API (no I/O), so the same code runs in the browser.
 */

type Decision = Extract<LedgerMessage, { t: "decision" }>;

interface Digester {
  digest(algorithm: "SHA-256", data: Uint8Array): Promise<ArrayBuffer>;
}

async function sha256(data: Uint8Array): Promise<Uint8Array> {
  // Typed loosely on purpose: crypto.subtle is undefined in a browser page served over plain HTTP.
  const subtle = (globalThis as { crypto?: { subtle?: Digester } }).crypto?.subtle;
  if (!subtle) {
    throw new Error("Web Crypto is not available here (browsers expose it only on HTTPS or localhost)");
  }
  return new Uint8Array(await subtle.digest("SHA-256", data));
}

const HEX64 = /^[0-9a-f]{64}$/;

function toHex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

function fromHex(hex: string): Uint8Array {
  if (!HEX64.test(hex)) throw new RangeError(`not a lowercase hex SHA-256 digest: ${hex}`);
  const out = new Uint8Array(32);
  for (let i = 0; i < 32; i++) out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

async function parent(left: string, right: string): Promise<string> {
  const both = new Uint8Array(64);
  both.set(fromHex(left), 0);
  both.set(fromHex(right), 32);
  return toHex(await sha256(both));
}

type Json = string | number | boolean | null | readonly Json[] | { readonly [key: string]: Json };

/** Canonical JSON: keys sorted, no whitespace. Undefined object values are left out. */
export function canonicalLedgerJson(value: Json): string {
  if (Array.isArray(value)) return `[${value.map((v: Json) => canonicalLedgerJson(v)).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const obj = value as { readonly [key: string]: Json | undefined };
    const keys = Object.keys(obj)
      .filter((k) => obj[k] !== undefined)
      .sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalLedgerJson(obj[k] as Json)}`).join(",")}}`;
  }
  if (typeof value === "number" && !Number.isFinite(value))
    throw new RangeError(`not a JSON number: ${value}`);
  return JSON.stringify(value);
}

/** The decision record a leaf commits to: the `decision` message without `ts`. */
export function decisionRecord(d: Decision): Omit<Decision, "ts"> {
  const record: Partial<Decision> = { ...d };
  delete record.ts;
  return record as Omit<Decision, "ts">;
}

/** Leaf hash of one decision: sha256(canonical JSON of the record), lowercase hex. */
export async function decisionLeafHash(d: Decision): Promise<string> {
  return toHex(await sha256(new TextEncoder().encode(canonicalLedgerJson(decisionRecord(d)))));
}

/** One step of an inclusion proof: the sibling digest and which side it sits on. */
export interface MerkleProofStep {
  hash: string;
  side: "left" | "right";
}

async function nextLevel(level: readonly string[]): Promise<string[]> {
  const out: string[] = [];
  for (let i = 0; i < level.length; i += 2) {
    const left = level[i] as string;
    out.push(await parent(left, level[i + 1] ?? left));
  }
  return out;
}

/** Root over leaf digests in the given order (see the definition above). Throws on an empty list. */
export async function merkleRoot(leaves: readonly string[]): Promise<string> {
  if (leaves.length === 0) throw new RangeError("a Merkle root needs at least one leaf");
  for (const l of leaves) fromHex(l);
  let level = [...leaves];
  while (level.length > 1) level = await nextLevel(level);
  return level[0] as string;
}

/** Inclusion proof for leaves[index], from the leaf level up. A single-leaf tree has an empty proof. */
export async function merkleProof(leaves: readonly string[], index: number): Promise<MerkleProofStep[]> {
  if (!Number.isInteger(index) || index < 0 || index >= leaves.length) {
    throw new RangeError(`leaf index ${index} is outside 0..${leaves.length - 1}`);
  }
  for (const l of leaves) fromHex(l);
  const proof: MerkleProofStep[] = [];
  let level = [...leaves];
  let i = index;
  while (level.length > 1) {
    const isRight = i % 2 === 1;
    const sibling = isRight ? (level[i - 1] as string) : (level[i + 1] ?? (level[i] as string));
    proof.push({ hash: sibling, side: isRight ? "left" : "right" });
    level = await nextLevel(level);
    i = Math.floor(i / 2);
  }
  return proof;
}

/** True when the leaf, hashed up through the proof, gives the root. */
export async function verifyMerkleProof(
  leaf: string,
  proof: readonly MerkleProofStep[],
  root: string,
): Promise<boolean> {
  if (!HEX64.test(leaf) || !HEX64.test(root)) return false;
  let h = leaf;
  for (const step of proof) {
    if (!HEX64.test(step.hash)) return false;
    h = step.side === "left" ? await parent(step.hash, h) : await parent(h, step.hash);
  }
  return h === root;
}

/** The day's decisions in leaf order (by id); throws on a repeated id. */
export function sortDecisions(decisions: readonly Decision[]): Decision[] {
  const sorted = [...decisions].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  for (let i = 1; i < sorted.length; i++) {
    const id = (sorted[i] as Decision).id;
    if (id === (sorted[i - 1] as Decision).id) throw new RangeError(`decision id ${id} appears twice`);
  }
  return sorted;
}

/** Root, count and leaf digests (in leaf order) of a set of decisions. */
export async function decisionSetRoot(
  decisions: readonly Decision[],
): Promise<{ root: string; count: number; leaves: string[]; ids: string[] }> {
  const sorted = sortDecisions(decisions);
  const leaves: string[] = [];
  for (const d of sorted) leaves.push(await decisionLeafHash(d));
  return { root: await merkleRoot(leaves), count: sorted.length, leaves, ids: sorted.map((d) => d.id) };
}

/** Proof that the decision with this id is in the set; what the API serves next to the record. */
export async function decisionProof(
  decisions: readonly Decision[],
  id: string,
): Promise<{ leaf: string; index: number; proof: MerkleProofStep[]; root: string; count: number }> {
  const { root, count, leaves, ids } = await decisionSetRoot(decisions);
  const index = ids.indexOf(id);
  if (index < 0) throw new RangeError(`decision ${id} is not in the set`);
  return { leaf: leaves[index] as string, index, proof: await merkleProof(leaves, index), root, count };
}

/**
 * Checks a served decision against a published `decision_set`: the record's leaf hashes up to the
 * root, the proof is as long as a tree of `count` leaves requires, and day and algorithm agree.
 */
export async function verifyDecisionInSet(
  decision: Decision,
  proof: readonly MerkleProofStep[],
  set: Extract<LedgerMessage, { t: "decision_set" }>,
): Promise<boolean> {
  if (decision.pd !== set.pd || decision.algo !== set.algo || set.count < 1) return false;
  let depth = 0;
  for (let n = set.count; n > 1; n = Math.ceil(n / 2)) depth++;
  if (proof.length !== depth) return false;
  return verifyMerkleProof(await decisionLeafHash(decision), proof, set.root);
}
