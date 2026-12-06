import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { parseMirrorJson, stringifyMirrorJson } from "@restaker/core";
import type { NodeEventInput, RecordNodeEventsResult } from "@restaker/db";
import {
  auditLog,
  createDb,
  leavingNodes,
  listLeavingSuggestions,
  nodeEvents,
  nodeFlagSuggestions,
} from "@restaker/db";
import { Mirror, sha256Hex, snapshotDigest, type ArchivedFile } from "@restaker/hedera";
import { and, eq, inArray, like } from "drizzle-orm";
import { migrateDatabase } from "../../../../packages/db/src/migrate.ts";
import { FileArchive } from "../archive/file-archive.ts";
import {
  archiveNodeEvents,
  archivedNodePages,
  dbNodeEventStore,
  decodeNodeTransaction,
  formatNodeEventsSummary,
  mirrorNodeEvents,
  nodeTransactionsPath,
  runNodeEventsJob,
  type NodeEventStore,
} from "./node-events.ts";

// Real mainnet snapshot files of period 20792, archived under chosen period labels and edited losslessly
// the way a changed network would differ (same helpers as health.test.ts).
const FIXTURE = join(import.meta.dirname, "../../../../packages/core/test/fixtures/mainnet/pd-20792");
const SNAPSHOT_FILES = ["network-stake.json", "network-nodes-1.json", "network-nodes-2.json"];
function archiveFixture(archive: FileArchive, period: number, edit?: (name: string, text: string) => string) {
  const files: ArchivedFile[] = SNAPSHOT_FILES.map((name) => {
    const raw = readFileSync(join(FIXTURE, name), "utf8");
    const text = edit ? edit(name, raw) : raw;
    return { name, url: name, source: "fixture", fetchedAt: "t", sha256: sha256Hex(text), text };
  });
  archive.writeSnapshot(period, snapshotDigest(files), files);
}
function editNodes(text: string, edit: (nodes: Record<string, unknown>[]) => Record<string, unknown>[]) {
  const page = parseMirrorJson(text) as { nodes: Record<string, unknown>[] };
  return stringifyMirrorJson({ ...page, nodes: edit(page.nodes) });
}
const nodeId = (n: Record<string, unknown>) => Number(n["node_id"]);

/**
 * The next day, changed: node 0 rotates its public key (no suggestion), node 5 is gone, node 9 announces
 * in its description, node 10 empties its endpoints and starts declining rewards, node 21's rewarded
 * stake falls from 165,628,021 to 16,562,802 HBAR, and node 99 appears.
 */
const changedDay = (name: string, text: string) => {
  if (name === "network-nodes-1.json") {
    return editNodes(text, (nodes) =>
      nodes
        .filter((n) => nodeId(n) !== 5)
        .map((n) => {
          switch (nodeId(n)) {
            case 0:
              return { ...n, public_key: "0x308201a2300d06092a864886f70d01010105000382018f00" };
            case 9:
              return { ...n, description: "leaving the council" };
            case 10:
              return { ...n, service_endpoints: [], decline_reward: true };
            case 21:
              return { ...n, stake_rewarded: 1_656_280_210_000_000n };
            default:
              return n;
          }
        }),
    );
  }
  if (name === "network-nodes-2.json") {
    return editNodes(text, (nodes) => {
      const last = nodes.at(-1);
      return last ? [...nodes, { ...last, node_id: 99n }] : nodes;
    });
  }
  return text;
};

const NODE9_DESCRIPTION = (
  parseMirrorJson(readFileSync(join(FIXTURE, "network-nodes-1.json"), "utf8")) as {
    nodes: Record<string, unknown>[];
  }
).nodes.find((n) => nodeId(n) === 9)?.["description"];

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "restaker-node-events-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const pair = (archive: FileArchive, p: number) =>
  archiveNodeEvents(
    { period: p - 1, nodePages: archivedNodePages(archive, p - 1) },
    { period: p, nodePages: archivedNodePages(archive, p) },
  );

describe("archiveNodeEvents on real mainnet node pages", () => {
  it("finds nothing when the 31 real nodes are unchanged", () => {
    const archive = new FileArchive(dir);
    archiveFixture(archive, 20791);
    archiveFixture(archive, 20792);
    expect(pair(archive, 20792)).toEqual([]);
  });

  it("records absence, creation, updates and a stake collapse, suggesting leaving only on leaving signals", () => {
    const archive = new FileArchive(dir);
    archiveFixture(archive, 20791);
    archiveFixture(archive, 20792, changedDay);
    const events = pair(archive, 20792);
    expect(events.map((e) => [e.eventKey, e.kind, e.fields])).toEqual([
      ["archive:20792:0:updated", "update", ["public_key"]],
      ["archive:20792:5:deleted", "absent", []],
      ["archive:20792:9:updated", "update", ["description"]],
      ["archive:20792:10:updated", "update", ["service_endpoints", "decline_reward"]],
      ["archive:20792:21:stake-drop", "update", ["stake_rewarded"]],
      ["archive:20792:99:created", "create", []],
    ]);
    const reasons = Object.fromEntries(events.map((e) => [e.nodeId, e.suggestLeaving ?? null]));
    expect(reasons).toEqual({
      0: null,
      5: "absent from the period 20792 snapshot (removed from the address book, or not reported)",
      9: `NODEUPDATE: description "${String(NODE9_DESCRIPTION)}" → "leaving the council"`,
      10: "NODEUPDATE: service_endpoints emptied; decline_reward false → true",
      21: "stake_rewarded fell 90% in one period (165,628,021 → 16,562,802 HBAR)",
      99: null,
    });
    const byNode = new Map(events.map((e) => [e.nodeId, e]));
    expect(byNode.get(0)?.detail).toEqual({ public_key: "changed" });
    expect(byNode.get(10)?.detail).toMatchObject({ decline_reward: { before: false, after: true } });
    expect(byNode.get(21)?.detail).toEqual({
      stake_rewarded: { before: "16562802100000000", after: "1656280210000000" },
    });
    // Every detail is plain JSON (bigints above 2^53 are strings), ready for the jsonb column.
    expect(() => JSON.stringify(events.map((e) => e.detail))).not.toThrow();
  });

  it("refuses periods that are not consecutive", () => {
    const archive = new FileArchive(dir);
    archiveFixture(archive, 20790);
    archiveFixture(archive, 20792);
    expect(() =>
      archiveNodeEvents(
        { period: 20790, nodePages: archivedNodePages(archive, 20790) },
        { period: 20792, nodePages: archivedNodePages(archive, 20792) },
      ),
    ).toThrow(/not consecutive/);
  });
});

// Real mainnet node transactions of periods 20775–20776, recorded from the public mirror
// (apps/agent/test/fixtures/node-transactions/pd-20776/manifest.json).
const TX_FIXTURES = join(import.meta.dirname, "../../test/fixtures/node-transactions/pd-20776");
const txFixture = (type: string) => readFileSync(join(TX_FIXTURES, `${type.toLowerCase()}.json`), "utf8");
const FROM = 20775 * 86_400;
const TO = 20777 * 86_400;
const BASE = "https://mirror.fixture";

/** A Mirror whose fetch serves fixture bodies by exact path (anything else is a 404). */
function fixtureMirror(bodies: Map<string, string>, status = 200) {
  const requested: string[] = [];
  const fetchFixture: typeof fetch = async (input) => {
    const url = String(input);
    requested.push(url);
    const body = bodies.get(url.slice(BASE.length));
    if (status !== 200) return new Response("unavailable", { status });
    return body === undefined
      ? new Response("not found", { status: 404 })
      : new Response(body, { status: 200 });
  };
  const mirror = new Mirror([{ name: "fixture", baseUrl: BASE }], {
    fetch: fetchFixture,
    retry: { sleep: async () => undefined, maxAttempts: 1 },
  });
  return { mirror, requested };
}
const realBodies = () =>
  new Map(
    (["NODECREATE", "NODEUPDATE", "NODEDELETE"] as const).map((t) => [
      nodeTransactionsPath(t, FROM, TO),
      txFixture(t),
    ]),
  );

// Mainnet has never had a NODEDELETE, so this one is built by hand with the HAPI field numbers:
// Transaction.signedTransactionBytes (5) → SignedTransaction.bodyBytes (1) → TransactionBody.nodeDelete
// (56) → NodeDeleteTransactionBody.node_id (1).
const varint = (n: number): number[] => (n < 0x80 ? [n] : [(n & 0x7f) | 0x80, ...varint(n >>> 7)]);
const ld = (field: number, bytes: number[]) => [
  ...varint((field << 3) | 2),
  ...varint(bytes.length),
  ...bytes,
];
const nodeDeleteBytes = (node: number) =>
  Buffer.from(ld(5, ld(1, ld(56, [...varint(1 << 3), ...varint(node)])))).toString("base64");

describe("node transactions from the mirror", () => {
  it("builds the exact paths the fixtures were recorded from", () => {
    const manifest = JSON.parse(readFileSync(join(TX_FIXTURES, "manifest.json"), "utf8")) as {
      files: { file: string; url: string }[];
    };
    for (const f of manifest.files) {
      const type = f.file.replace(".json", "").toUpperCase() as "NODECREATE";
      expect(`https://mainnet-public.mirrornode.hedera.com${nodeTransactionsPath(type, FROM, TO)}`).toBe(
        f.url,
      );
    }
  });

  it("decodes the target node and the fields set from real NODEUPDATE bytes", () => {
    const page = JSON.parse(txFixture("NODEUPDATE")) as { transactions: { bytes: string }[] };
    expect(page.transactions.map((t) => decodeNodeTransaction(t.bytes))).toEqual([
      { kind: "update", nodeId: 37, fields: ["description"] },
      {
        kind: "update",
        nodeId: 21,
        fields: ["description", "gossip_endpoint", "gossip_ca_certificate", "grpc_certificate_hash"],
      },
      ...[43, 18, 33, 19, 35].map((nodeId) => ({
        kind: "update",
        nodeId,
        fields: ["associated_registered_node_list"],
      })),
    ]);
    const create = JSON.parse(txFixture("NODECREATE")) as { transactions: { bytes: string }[] };
    expect(decodeNodeTransaction(create.transactions[0]?.bytes ?? "")).toEqual({
      kind: "create",
      nodeId: null,
      fields: [],
    });
    expect(decodeNodeTransaction(nodeDeleteBytes(300))).toEqual({ kind: "delete", nodeId: 300, fields: [] });
  });

  it("turns the real feed into events keyed on consensus time; NODECREATE is reported, not stored", async () => {
    const { mirror, requested } = fixtureMirror(realBodies());
    const r = await mirrorNodeEvents(mirror, FROM, TO);
    expect(requested).toHaveLength(3);
    expect(r.events.map((e) => [e.nodeId, e.kind, e.pd, e.eventKey, e.suggestLeaving])).toEqual([
      [37, "update", 20775, "mirror:1795019525.783232104", null],
      [21, "update", 20775, "mirror:1795019526.768392298", null],
      [43, "update", 20775, "mirror:1795020875.746004916", null],
      [18, "update", 20775, "mirror:1795020881.017694978", null],
      [33, "update", 20775, "mirror:1795020885.723593537", null],
      [19, "update", 20775, "mirror:1795020891.133445380", null],
      [35, "update", 20775, "mirror:1795020895.977043885", null],
    ]);
    expect(r.events[0]).toMatchObject({
      source: "mirror",
      fields: ["description"],
      detail: { transactionId: "0.0.2-1795019520-000000000", consensusTimestamp: "1795019525.783232104" },
      sourceUrl: `${BASE}${nodeTransactionsPath("NODEUPDATE", FROM, TO)}`,
    });
    expect(r.unattributed).toEqual([
      {
        type: "NODECREATE",
        transactionId: "0.0.2-1795019400-000000000",
        consensusTimestamp: "1795019405.875387104",
        note: "NODECREATE: the node id is assigned by the network; the next snapshot diff records it",
      },
    ]);
  });

  it("suggests leaving on a NODEDELETE", async () => {
    const bodies = realBodies();
    bodies.set(
      nodeTransactionsPath("NODEDELETE", FROM, TO),
      JSON.stringify({
        transactions: [
          {
            consensus_timestamp: "1795050000.000000001",
            transaction_id: "0.0.2-1795049990-000000000",
            name: "NODEDELETE",
            result: "SUCCESS",
            bytes: nodeDeleteBytes(300),
          },
        ],
        links: { next: null },
      }),
    );
    const r = await mirrorNodeEvents(fixtureMirror(bodies).mirror, FROM, TO);
    expect(r.events.at(-1)).toMatchObject({
      nodeId: 300,
      kind: "delete",
      pd: 20776,
      suggestLeaving: "NODEDELETE 0.0.2-1795049990-000000000 at 1795050000.000000001",
    });
  });
});

/** In-memory store: what the job hands to the database. */
function memoryStore(): NodeEventStore & { calls: NodeEventInput[][] } {
  const calls: NodeEventInput[][] = [];
  return {
    calls,
    record: async (events): Promise<RecordNodeEventsResult> => {
      calls.push([...events]);
      return { inserted: events.map((e) => e.eventKey), existing: [], suggested: [], alreadyLeaving: [] };
    },
  };
}

describe("runNodeEventsJob", () => {
  it("diffs the latest archived period and reads the feed of that period and the one before", async () => {
    const archive = new FileArchive(dir);
    archiveFixture(archive, 20775);
    archiveFixture(archive, 20776, changedDay);
    const store = memoryStore();
    const { mirror, requested } = fixtureMirror(realBodies());
    const s = await runNodeEventsJob({ archive, store, mirror }, { now: new Date("2026-12-06T00:10:00Z") });
    expect(s.period).toBe(20776);
    expect(s.archive.status).toBe("ok");
    expect(s.archive.events.map((e) => e.eventKey)).toEqual([
      "archive:20776:0:updated",
      "archive:20776:5:deleted",
      "archive:20776:9:updated",
      "archive:20776:10:updated",
      "archive:20776:21:stake-drop",
      "archive:20776:99:created",
    ]);
    expect(s.mirror.status).toBe("ok");
    expect(s.mirror.events).toHaveLength(7);
    expect(
      requested.every((u) => u.includes(`timestamp=gte:${FROM}.000000000&timestamp=lt:${TO}.000000000`)),
    ).toBe(true);
    expect(store.calls).toEqual([[...s.archive.events, ...s.mirror.events]]);
    const text = formatNodeEventsSummary(s);
    expect(text).toContain("node-events for period 20776");
    expect(text).toContain("NODECREATE 0.0.2-1795019400-000000000");
  });

  it("still stores the archive events when the mirror fails", async () => {
    const archive = new FileArchive(dir);
    archiveFixture(archive, 20775);
    archiveFixture(archive, 20776, changedDay);
    const store = memoryStore();
    const s = await runNodeEventsJob({ archive, store, mirror: fixtureMirror(new Map(), 503).mirror });
    expect(s.mirror.status).toBe("failed");
    expect(store.calls[0]).toHaveLength(6);
  });

  it("skips the diff until the period before is archived", async () => {
    const archive = new FileArchive(dir);
    archiveFixture(archive, 20776);
    const store = memoryStore();
    const s = await runNodeEventsJob({ archive, store });
    expect(s.archive).toEqual({
      status: "skipped",
      detail: "needs period 20775 to diff period 20776",
      events: [],
    });
    expect(s.mirror.status).toBe("skipped");
    expect(store.calls).toEqual([[]]);
  });
});

const ownerUrl = process.env["TEST_MIGRATION_DATABASE_URL"];
const appUrl = process.env["TEST_DATABASE_URL"];
const PD = 99_301; // a period label no real data uses
const ACTOR = "test-node-events";

describe.skipIf(!ownerUrl || !appUrl)("runNodeEventsJob on the database (live)", () => {
  let conn: ReturnType<typeof createDb>;
  let owner: ReturnType<typeof createDb>;
  const clean = async () => {
    const ids = (
      await conn.db
        .select({ id: nodeEvents.id })
        .from(nodeEvents)
        .where(like(nodeEvents.eventKey, `archive:${PD}:%`))
    ).map((r) => r.id);
    if (ids.length > 0) {
      await conn.db.delete(nodeFlagSuggestions).where(inArray(nodeFlagSuggestions.eventId, ids));
      await conn.db.delete(nodeEvents).where(inArray(nodeEvents.id, ids));
    }
    await owner.db.delete(auditLog).where(and(eq(auditLog.actor, ACTOR), eq(auditLog.entity, "node")));
  };
  beforeAll(async () => {
    await migrateDatabase(ownerUrl ?? "");
    conn = createDb(appUrl ?? "");
    owner = createDb(ownerUrl ?? "");
    await clean();
  });
  afterAll(async () => {
    await clean();
    await conn.close();
    await owner.close();
  });

  it("stores events once, opens suggestions for leaving signals, and never flags a node", async () => {
    const archive = new FileArchive(dir);
    archiveFixture(archive, PD - 1);
    archiveFixture(archive, PD, changedDay);
    const store = dbNodeEventStore(conn.db);
    const now = new Date("2026-12-06T00:10:00.000Z");
    const first = await runNodeEventsJob({ archive, store }, { now, actor: ACTOR });
    expect(first.stored.inserted).toHaveLength(6);
    expect(first.stored.suggested.map((g) => g.nodeId)).toEqual([5, 9, 10, 21]);

    const again = await runNodeEventsJob({ archive, store }, { now, actor: ACTOR });
    expect(again.stored).toMatchObject({ inserted: [], suggested: [] });
    expect(again.stored.existing).toHaveLength(6);

    const leaving = await leavingNodes(conn.db);
    for (const n of [5, 9, 10, 21]) expect(leaving).not.toContain(n);
    const open = (await listLeavingSuggestions(conn.db, { state: "open" })).filter((s) => s.event?.pd === PD);
    expect(open.map((s) => s.nodeId).sort((a, b) => a - b)).toEqual([5, 9, 10, 21]);
    expect(open.find((s) => s.nodeId === 5)?.event).toMatchObject({ kind: "absent", source: "archive" });

    const [row] = await conn.db
      .select()
      .from(nodeEvents)
      .where(eq(nodeEvents.eventKey, `archive:${PD}:21:stake-drop`));
    expect(row).toMatchObject({
      nodeId: 21,
      kind: "update",
      pd: PD,
      fields: ["stake_rewarded"],
      detail: { stake_rewarded: { before: "16562802100000000", after: "1656280210000000" } },
      observedAt: now,
    });
  });
});
