import { and, desc, eq, inArray, like } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { leavingNodes } from "../src/controls.ts";
import { migrateDatabase } from "../src/migrate.ts";
import type { NodeEventInput } from "../src/ops-store.ts";
import {
  clearLeaving,
  confirmLeaving,
  listLeavingSuggestions,
  nodeFlags,
  OpsError,
  opsOverview,
  recordNodeEvents,
  rejectLeaving,
} from "../src/ops-store.ts";
import { auditLog, ledgerOutbox, nodeEvents, nodeFlagSuggestions, nodes } from "../src/schema.ts";
import { createDb } from "../src/store.ts";

const ownerUrl = process.env["TEST_MIGRATION_DATABASE_URL"];
const appUrl = process.env["TEST_DATABASE_URL"];
// Node ids no real node has, below store.test.ts's 9000+ range; this file only touches these.
const N1 = 8_101;
const N2 = 8_102;
const N3 = 8_103;
const UNKNOWN = 8_199;
const NODES = [N1, N2, N3, UNKNOWN];
const PD = 99_200;
const ACTOR = "test-ops-store";
const OUTBOX = "test-ops-store:";

const event = (nodeId: number, signal: string, extra: Partial<NodeEventInput> = {}): NodeEventInput => ({
  eventKey: `archive:${PD}:${nodeId}:${signal}`,
  nodeId,
  kind: "update",
  pd: PD,
  source: "archive",
  fields: [],
  ...extra,
});

const T0 = new Date("2026-12-06T00:10:00.000Z");
const T1 = new Date("2026-12-06T09:00:00.000Z");

describe.skipIf(!ownerUrl || !appUrl)("operator console store (live database)", () => {
  let conn: ReturnType<typeof createDb>;
  let owner: ReturnType<typeof createDb>;

  const clean = async () => {
    await conn.db.delete(nodeFlagSuggestions).where(inArray(nodeFlagSuggestions.nodeId, NODES));
    await conn.db.delete(nodeEvents).where(inArray(nodeEvents.nodeId, NODES));
    await conn.db.delete(nodes).where(inArray(nodes.nodeId, NODES));
    await conn.db.delete(ledgerOutbox).where(like(ledgerOutbox.msgId, `${OUTBOX}%`));
    // audit_log is insert-only for the application role: the owner cleans up.
    await owner.db
      .delete(auditLog)
      .where(and(eq(auditLog.entity, "node"), inArray(auditLog.entityId, NODES.map(String))));
  };
  const audits = (nodeId: number) =>
    conn.db
      .select()
      .from(auditLog)
      .where(and(eq(auditLog.entity, "node"), eq(auditLog.entityId, String(nodeId))))
      .orderBy(desc(auditLog.id));

  beforeAll(async () => {
    await migrateDatabase(ownerUrl ?? "");
    conn = createDb(appUrl ?? "");
    owner = createDb(ownerUrl ?? "");
    await clean();
    await conn.db.insert(nodes).values(
      [N1, N2, N3].map((nodeId) => ({
        nodeId,
        nodeAccountId: `0.0.${nodeId}`,
        description: "test node",
        firstSeenPd: PD - 10,
        lastSeenPd: PD,
      })),
    );
  });
  afterAll(async () => {
    await clean();
    await conn.close();
    await owner.close();
  });

  const events = [
    event(N1, "deleted", { kind: "absent", suggestLeaving: `absent from the period ${PD} snapshot` }),
    event(N2, "updated", {
      fields: ["decline_reward", "service_endpoints"],
      detail: { decline_reward: { before: false, after: true } },
      suggestLeaving: "decline_reward false → true",
    }),
    event(N3, "created", { kind: "create" }),
  ];

  it("stores events idempotently and opens one suggestion per suggesting event, never a flag", async () => {
    const first = await recordNodeEvents(conn.db, events, { actor: ACTOR, now: T0 });
    expect(first.inserted).toEqual(events.map((e) => e.eventKey));
    expect(first.existing).toEqual([]);
    expect(first.suggested.map((s) => [s.nodeId, s.reason])).toEqual([
      [N1, `absent from the period ${PD} snapshot`],
      [N2, "decline_reward false → true"],
    ]);

    const again = await recordNodeEvents(conn.db, events, { actor: ACTOR, now: T1 });
    expect(again).toEqual({
      inserted: [],
      existing: events.map((e) => e.eventKey),
      suggested: [],
      alreadyLeaving: [],
    });

    const [row] = await conn.db
      .select()
      .from(nodeEvents)
      .where(eq(nodeEvents.eventKey, events[1]?.eventKey ?? ""));
    expect(row).toMatchObject({
      nodeId: N2,
      kind: "update",
      pd: PD,
      source: "archive",
      fields: ["decline_reward", "service_endpoints"],
      detail: { decline_reward: { before: false, after: true } },
      observedAt: T0,
      confirmedBy: null,
    });

    // A suggestion is not a flag: the allocator's exclusion list does not see it.
    expect(await leavingNodes(conn.db)).not.toContain(N1);
    expect(await nodeFlags(conn.db, N1)).toEqual([]);
    const open = await listLeavingSuggestions(conn.db, { nodeId: N1 });
    expect(open).toHaveLength(1);
    expect(open[0]).toMatchObject({
      nodeId: N1,
      state: "open",
      source: ACTOR,
      suggestedAt: T0,
      reviewedBy: null,
      event: { kind: "absent", pd: PD, source: "archive", fields: [] },
    });
    expect((await audits(N1)).map((a) => a.action)).toEqual(["suggest_leaving"]);
    expect(await listLeavingSuggestions(conn.db, { nodeId: N3 })).toEqual([]);
  });

  it("confirm sets the flag the allocator reads, closes the suggestion and audits once", async () => {
    const r = await confirmLeaving(conn.db, N1, {
      actor: " test-operator ",
      reason: " council notice ",
      now: T1,
    });
    expect(r).toMatchObject({ nodeId: N1, flags: ["leaving"], wasLeaving: false, changed: true });
    expect(r.suggestions).toHaveLength(1);
    expect(await leavingNodes(conn.db)).toContain(N1);

    const [s] = await listLeavingSuggestions(conn.db, { nodeId: N1, state: "all" });
    expect(s).toMatchObject({
      state: "confirmed",
      reviewedBy: "test-operator",
      reviewedAt: T1,
      reviewReason: "council notice",
    });
    const [ev] = await conn.db
      .select()
      .from(nodeEvents)
      .where(eq(nodeEvents.eventKey, events[0]?.eventKey ?? ""));
    expect(ev).toMatchObject({ confirmedBy: "test-operator", confirmedAt: T1 });

    const [audit] = await audits(N1);
    expect(audit).toMatchObject({
      actor: "test-operator",
      action: "confirm_leaving",
      at: T1,
      before: { flags: [], openSuggestions: [String(s?.id)] },
      after: { flags: ["leaving"], reason: "council notice", confirmedSuggestions: [String(s?.id)] },
    });

    // Confirming again changes nothing and writes no audit row.
    const again = await confirmLeaving(conn.db, N1, { actor: "test-operator", reason: "again", now: T1 });
    expect(again).toMatchObject({ wasLeaving: true, changed: false, suggestions: [] });
    expect((await audits(N1)).map((a) => a.action)).toEqual(["confirm_leaving", "suggest_leaving"]);

    // A new hint about a node already flagged leaving opens no suggestion.
    const later = await recordNodeEvents(
      conn.db,
      [
        event(N1, "stake-drop", {
          pd: PD + 1,
          eventKey: `archive:${PD + 1}:${N1}:stake-drop`,
          suggestLeaving: "stake fell",
        }),
      ],
      { actor: ACTOR, now: T1 },
    );
    expect(later.suggested).toEqual([]);
    expect(later.alreadyLeaving).toEqual([`archive:${PD + 1}:${N1}:stake-drop`]);
  });

  it("reject closes the suggestion without flagging, and is not reopened by a re-run", async () => {
    const r = await rejectLeaving(conn.db, N2, {
      actor: "test-operator",
      reason: "routine endpoint move",
      now: T1,
    });
    expect(r).toMatchObject({ nodeId: N2, flags: [], wasLeaving: false, changed: true });
    expect(await leavingNodes(conn.db)).not.toContain(N2);
    expect(await listLeavingSuggestions(conn.db, { nodeId: N2 })).toEqual([]);
    const [s] = await listLeavingSuggestions(conn.db, { nodeId: N2, state: "rejected" });
    expect(s).toMatchObject({ reviewedBy: "test-operator", reviewReason: "routine endpoint move" });
    expect((await audits(N2))[0]).toMatchObject({ action: "reject_leaving", after: { flags: [] } });

    await expect(
      rejectLeaving(conn.db, N2, { actor: "test-operator", reason: "twice", now: T1 }),
    ).rejects.toBeInstanceOf(OpsError);
    const rerun = await recordNodeEvents(conn.db, events, { actor: ACTOR, now: T1 });
    expect(rerun.suggested).toEqual([]);
    expect(await listLeavingSuggestions(conn.db, { nodeId: N2 })).toEqual([]);
  });

  it("clear removes the confirmed flag; clearing an unflagged node is an error", async () => {
    const r = await clearLeaving(conn.db, N1, {
      actor: "test-operator",
      reason: "announcement withdrawn",
      now: T1,
    });
    expect(r).toMatchObject({ flags: [], wasLeaving: true, changed: true });
    expect(await leavingNodes(conn.db)).not.toContain(N1);
    expect((await audits(N1))[0]).toMatchObject({
      action: "clear_leaving",
      before: { flags: ["leaving"] },
      after: { flags: [], reason: "announcement withdrawn" },
    });
    await expect(clearLeaving(conn.db, N1, { actor: "x", reason: "y" })).rejects.toThrow(
      /not flagged leaving/,
    );
  });

  it("refuses an unknown node, a missing reason and a missing actor", async () => {
    await expect(confirmLeaving(conn.db, UNKNOWN, { actor: "x", reason: "y" })).rejects.toThrow(
      /not in the nodes table/,
    );
    await expect(confirmLeaving(conn.db, N3, { actor: "x", reason: "  " })).rejects.toBeInstanceOf(OpsError);
    await expect(confirmLeaving(conn.db, N3, { actor: "", reason: "y" })).rejects.toBeInstanceOf(OpsError);
    await expect(confirmLeaving(conn.db, -1, { actor: "x", reason: "y" })).rejects.toBeInstanceOf(OpsError);
    expect(await nodeFlags(conn.db, N3)).toEqual([]);
  });

  it("opsOverview shows the outbox, controls, open suggestions, open proposals and recent audit", async () => {
    const oldest = new Date("2001-01-01T00:00:00.000Z");
    await conn.db.insert(ledgerOutbox).values([
      { msgId: `${OUTBOX}pending`, payload: "{}", queuedAt: oldest },
      { msgId: `${OUTBOX}submitted`, payload: "{}", state: "submitted", submittedTx: "0.0.1@1.1" },
      { msgId: `${OUTBOX}confirmed`, payload: "{}", state: "confirmed", topicSeq: 1n, runningHash: "00" },
    ]);
    await recordNodeEvents(
      conn.db,
      [
        event(N3, "deleted", {
          kind: "absent",
          pd: PD + 2,
          eventKey: `archive:${PD + 2}:${N3}:deleted`,
          suggestLeaving: "absent",
        }),
      ],
      { actor: ACTOR, now: T1 },
    );
    const now = new Date("2001-01-01T01:00:00.000Z");
    const o = await opsOverview(conn.db, { now, auditLimit: 500 });
    expect(o.at).toBe(now);
    expect(o.outbox.pending).toBeGreaterThanOrEqual(1);
    expect(o.outbox.submitted).toBeGreaterThanOrEqual(1);
    expect(o.outbox.oldestPendingAt).toEqual(oldest);
    expect(o.outbox.oldestPendingAgeSeconds).toBe(3600);
    expect(o.outbox.lastConfirmedSeq).toBeTypeOf("bigint");
    expect(o.controls.map((c) => c.key)).toEqual(["proposals", "fee_pulls"]);
    expect(o.leaving.confirmed).not.toContain(N3);
    expect(o.leaving.open.filter((s) => NODES.includes(s.nodeId)).map((s) => [s.nodeId, s.reason])).toEqual([
      [N3, "absent"],
    ]);
    expect(o.openProposals).toBeGreaterThanOrEqual(0);
    const mine = o.recentAudit.filter((a) => a.entity === "node" && NODES.map(String).includes(a.entityId));
    expect(mine[0]).toMatchObject({ entityId: String(N3), action: "suggest_leaving" });
  });
});
