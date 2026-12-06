import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { OpsOverview } from "@restaker/db";
import { createDb } from "@restaker/db";
import { Mirror } from "@restaker/hedera";
import { migrateDatabase } from "../../../../packages/db/src/migrate.ts";
import { FileArchive } from "../archive/file-archive.ts";
import type { HealthCheck } from "./health.ts";
import { attention, buildOpsView, formatAge, formatOpsView, opsViewJson, type OpsView } from "./ops-view.ts";

const AT = new Date("2026-12-06T09:00:00.000Z");

const overview = (extra: Partial<OpsOverview> = {}): OpsOverview => ({
  at: AT,
  outbox: {
    pending: 3,
    submitted: 1,
    confirmed: 120,
    failed: 0,
    oldestPendingAt: new Date("2026-12-06T07:45:00.000Z"),
    oldestPendingAgeSeconds: 4500,
    lastConfirmedSeq: 9_007_199_254_740_993n,
  },
  controls: [
    { key: "proposals", enabled: true, reason: null, changedAt: null, changedBy: null },
    {
      key: "fee_pulls",
      enabled: false,
      reason: "allowance anomaly",
      changedAt: new Date("2026-12-06T08:00:00.000Z"),
      changedBy: "ops",
    },
  ],
  leaving: {
    confirmed: [23],
    open: [
      {
        id: 12n,
        nodeId: 5,
        reason: "absent from the period 20793 snapshot (removed from the address book, or not reported)",
        source: "agent:node-events",
        suggestedAt: new Date("2026-12-06T00:10:00.000Z"),
        state: "open",
        reviewedBy: null,
        reviewedAt: null,
        reviewReason: null,
        event: { id: 40n, kind: "absent", pd: 20793, source: "archive", fields: [] },
      },
    ],
  },
  openProposals: 4,
  recentAudit: [
    {
      id: 77n,
      at: new Date("2026-12-06T08:00:00.000Z"),
      actor: "ops",
      entity: "operator_control",
      entityId: "fee_pulls",
      action: "disable",
      before: null,
      after: { enabled: false },
    },
  ],
  ...extra,
});

const checks: HealthCheck[] = [
  { name: "period-captured", status: "ok", detail: "period 20793 archived" },
  { name: "node-events", status: "alert", detail: "period 20792→20793: deleted or absent: [5]" },
  { name: "kms", status: "skipped", detail: "no KMS keys configured" },
];

describe("ops view formatting", () => {
  const view: OpsView = { at: AT, overview: overview(), checks };

  it("lists what needs an operator: health alerts, switches off, open leaving suggestions", () => {
    expect(attention(view)).toEqual([
      "node-events: period 20792→20793: deleted or absent: [5]",
      "kill switch: fee_pulls are OFF (allowance anomaly)",
      "leaving: 1 open suggestion(s) to review for node(s) 5",
    ]);
    const failed = {
      ...view,
      overview: overview({ outbox: { ...overview().outbox, failed: 2 } }),
      checks: [],
    };
    expect(attention(failed)).toContain("ledger outbox: 2 failed message(s)");
  });

  it("renders a compact text view", () => {
    expect(formatOpsView(view)).toBe(
      [
        "Restaker operator console, 2026-12-06T09:00:00Z",
        "",
        "Attention (3)",
        "  ! node-events: period 20792→20793: deleted or absent: [5]",
        "  ! kill switch: fee_pulls are OFF (allowance anomaly)",
        "  ! leaving: 1 open suggestion(s) to review for node(s) 5",
        "",
        "Health: 1 ok, 1 alert, 1 skipped (kms)",
        "",
        "Kill switches",
        "  proposals  on   never set",
        "  fee_pulls  OFF  allowance anomaly (ops, 2026-12-06T08:00:00Z)",
        "",
        "Ledger outbox: 3 pending, oldest 1h 15m, 1 submitted, 0 failed, 120 confirmed; last topic seq 9007199254740993",
        "Open proposals: 4",
        "",
        "Leaving: confirmed [23]; 1 open suggestion(s)",
        "  #12 node 5 2026-12-06T00:10:00Z: absent from the period 20793 snapshot (removed from the address book, or not reported) [archive absent pd 20793]",
        '  review: agent leaving confirm|reject <node> --reason "..." --actor <name>',
        "",
        "Recent audit (1)",
        "  2026-12-06T08:00:00Z ops operator_control/fee_pulls disable",
      ].join("\n"),
    );
  });

  it("serialises to plain JSON (bigints as strings, dates as ISO)", () => {
    const json = JSON.parse(JSON.stringify(opsViewJson(view))) as {
      at: string;
      overview: OpsOverview & { outbox: { lastConfirmedSeq: string } };
      attention: string[];
    };
    expect(json.at).toBe("2026-12-06T09:00:00.000Z");
    expect(json.overview.outbox.lastConfirmedSeq).toBe("9007199254740993");
    expect(json.overview.leaving.open[0]?.id).toBe("12");
    expect(json.attention).toHaveLength(3);
  });

  it("formats ages", () => {
    expect([45, 600, 4500, 200_000].map(formatAge)).toEqual(["45s", "10m", "1h 15m", "2d 7h"]);
  });
});

const ownerUrl = process.env["TEST_MIGRATION_DATABASE_URL"];
const appUrl = process.env["TEST_DATABASE_URL"];

describe.skipIf(!ownerUrl || !appUrl)("buildOpsView (live database)", () => {
  let conn: ReturnType<typeof createDb>;
  let dir: string;
  beforeAll(async () => {
    await migrateDatabase(ownerUrl ?? "");
    conn = createDb(appUrl ?? "");
    dir = mkdtempSync(join(tmpdir(), "restaker-ops-view-"));
  });
  afterAll(async () => {
    await conn.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("combines the database overview with the health checks", async () => {
    // A mirror that answers 503: the mirror-lag check turns into an alert instead of throwing.
    const down = new Mirror([{ name: "down", baseUrl: "https://mirror.down" }], {
      fetch: async () => new Response("unavailable", { status: 503 }),
      retry: { sleep: async () => undefined, maxAttempts: 1 },
    });
    const v = await buildOpsView(
      { db: conn.db, health: { mirror: down, archive: new FileArchive(dir) } },
      { now: AT, auditLimit: 5 },
    );
    expect(v.overview.controls.map((c) => c.key)).toEqual(["proposals", "fee_pulls"]);
    expect(v.overview.recentAudit.length).toBeLessThanOrEqual(5);
    const byName = Object.fromEntries(v.checks.map((c) => [c.name, c.status]));
    expect(byName["mirror-lag"]).toBe("alert");
    expect(byName["outbox-backlog"]).not.toBe("skipped");
    expect(attention(v).some((a) => a.startsWith("mirror-lag: "))).toBe(true);
    expect(formatOpsView(v)).toContain("Kill switches");
    expect(() => JSON.stringify(opsViewJson(v))).not.toThrow();

    const noHealth = await buildOpsView({ db: conn.db }, { now: AT });
    expect(noHealth.checks).toEqual([]);
    expect(formatOpsView(noHealth)).toContain("Health: not run");
  });
});
