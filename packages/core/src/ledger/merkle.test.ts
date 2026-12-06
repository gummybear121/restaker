import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  canonicalLedgerJson,
  decisionLeafHash,
  decisionProof,
  decisionSetRoot,
  merkleProof,
  merkleRoot,
  verifyDecisionInSet,
  verifyMerkleProof,
} from "./merkle.ts";
import type { LedgerMessage } from "./messages.ts";

type Decision = Extract<LedgerMessage, { t: "decision" }>;

const sha = (data: Buffer | string) => createHash("sha256").update(data).digest("hex");
const node = (l: string, r: string) => sha(Buffer.concat([Buffer.from(l, "hex"), Buffer.from(r, "hex")]));
const leaf = (i: number) => sha(`leaf ${i}`);
const SNAP = "13fbcd6967037a2788443b470091a555396b7950ec769b40fe98e0711a7f6b06";

function decision(account: string, ts = "2026-12-05T00:01:00.000Z"): Decision {
  return {
    p: "restaker",
    v: 1,
    t: "decision",
    id: `decision:20792:${account}`,
    pd: 20792,
    ts,
    c: account,
    from: 3,
    to: 21,
    b: "1000000000000",
    rFrom: "4000",
    rTo: "5400",
    gainDay: "14000000",
    forfeit: "40000000",
    snap: SNAP,
    algo: "wf-v1.0.0",
  };
}

describe("merkleRoot (pairwise sha256 of raw digests, last duplicated on odd levels)", () => {
  it("matches an independent node:crypto computation for 1 to 9 leaves", async () => {
    for (let n = 1; n <= 9; n++) {
      const leaves = Array.from({ length: n }, (_, i) => leaf(i));
      let level = leaves;
      while (level.length > 1) {
        const next: string[] = [];
        for (let i = 0; i < level.length; i += 2)
          next.push(node(level[i] as string, level[i + 1] ?? (level[i] as string)));
        level = next;
      }
      expect(await merkleRoot(leaves)).toBe(level[0]);
    }
  });

  it("is the leaf itself for one leaf and refuses an empty set or a bad digest", async () => {
    expect(await merkleRoot([leaf(0)])).toBe(leaf(0));
    await expect(merkleRoot([])).rejects.toThrow(RangeError);
    await expect(merkleRoot(["ABC"])).rejects.toThrow(RangeError);
  });

  it("hand-checks three leaves: root = H(H(a||b) || H(c||c))", async () => {
    const [a, b, c] = [leaf(0), leaf(1), leaf(2)];
    expect(await merkleRoot([a, b, c])).toBe(node(node(a, b), node(c, c)));
  });
});

describe("merkleProof and verifyMerkleProof", () => {
  it("proves every leaf of trees of 1 to 13 leaves", async () => {
    for (let n = 1; n <= 13; n++) {
      const leaves = Array.from({ length: n }, (_, i) => leaf(i));
      const root = await merkleRoot(leaves);
      for (let i = 0; i < n; i++) {
        const proof = await merkleProof(leaves, i);
        expect(await verifyMerkleProof(leaf(i), proof, root)).toBe(true);
      }
    }
  });

  it("rejects a leaf that is not in the tree, a tampered proof and a wrong root", async () => {
    const leaves = Array.from({ length: 5 }, (_, i) => leaf(i));
    const root = await merkleRoot(leaves);
    const proof = await merkleProof(leaves, 2);
    expect(await verifyMerkleProof(leaf(99), proof, root)).toBe(false);
    const tampered = proof.map((s, i) => (i === 0 ? { ...s, hash: leaf(98) } : s));
    expect(await verifyMerkleProof(leaf(2), tampered, root)).toBe(false);
    const flipped = proof.map((s, i) => (i === 0 ? { ...s, side: "left" as const } : s));
    expect(await verifyMerkleProof(leaf(2), flipped, root)).toBe(false);
    expect(await verifyMerkleProof(leaf(2), proof, leaf(0))).toBe(false);
    await expect(merkleProof(leaves, 5)).rejects.toThrow(RangeError);
  });
});

describe("decision sets", () => {
  it("hashes the canonical JSON of the decision without ts", async () => {
    const d = decision("0.0.1001");
    const record = { ...d } as Partial<Decision>;
    delete record.ts;
    const keys = Object.keys(record).sort();
    const json = `{${keys.map((k) => `${JSON.stringify(k)}:${JSON.stringify(record[k as keyof Decision])}`).join(",")}}`;
    expect(canonicalLedgerJson(record as never)).toBe(json);
    expect(await decisionLeafHash(d)).toBe(sha(json));
    // ts is not part of the leaf, so a re-run of the same day gives the same leaf.
    expect(await decisionLeafHash(decision("0.0.1001", "2026-12-05T09:00:00.000Z"))).toBe(sha(json));
  });

  it("orders leaves by id, so the root does not depend on input order, and refuses repeated ids", async () => {
    const ds = ["0.0.1003", "0.0.1001", "0.0.1002"].map((a) => decision(a));
    const a = await decisionSetRoot(ds);
    const b = await decisionSetRoot([...ds].reverse());
    expect(a.root).toBe(b.root);
    expect(a.ids).toEqual(["decision:20792:0.0.1001", "decision:20792:0.0.1002", "decision:20792:0.0.1003"]);
    expect(a.count).toBe(3);
    await expect(decisionSetRoot([...ds, decision("0.0.1002")])).rejects.toThrow(/appears twice/);
  });

  it("lets anyone check a served decision against the published decision_set", async () => {
    const ds = Array.from({ length: 60 }, (_, i) => decision(`0.0.${2000 + i}`));
    const { root, count } = await decisionSetRoot(ds);
    const set: Extract<LedgerMessage, { t: "decision_set" }> = {
      p: "restaker",
      v: 1,
      t: "decision_set",
      id: "decision_set:20792",
      pd: 20792,
      ts: "2026-12-05T00:01:00.000Z",
      root,
      count,
      algo: "wf-v1.0.0",
    };
    const target = ds[17] as Decision;
    const p = await decisionProof(ds, target.id);
    expect(p.root).toBe(root);
    expect(await verifyDecisionInSet(target, p.proof, set)).toBe(true);
    // A changed amount, a decision of another day, or a count that does not fit the proof all fail.
    expect(await verifyDecisionInSet({ ...target, b: "1" }, p.proof, set)).toBe(false);
    expect(await verifyDecisionInSet(decision("0.0.9999"), p.proof, set)).toBe(false);
    expect(await verifyDecisionInSet(target, p.proof, { ...set, count: 200 })).toBe(false);
    await expect(decisionProof(ds, "decision:20792:0.0.1")).rejects.toThrow(/not in the set/);
  });
});
