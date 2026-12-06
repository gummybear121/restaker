import { is } from "drizzle-orm";
import { getTableConfig, PgTable } from "drizzle-orm/pg-core";
import { describe, expect, it } from "vitest";
import * as schema from "./schema.ts";

const tables = (Object.values(schema) as unknown[]).filter((v): v is PgTable => is(v, PgTable));
const configs = tables.map(getTableConfig);
const byName = new Map(configs.map((c) => [c.name, c]));

/** Section 4.4 tables, plus network_config (V9). */
const PLAN_TABLES = [
  "periods",
  "node_snapshots",
  "network_snapshots",
  "nodes",
  "node_events",
  "account_scans",
  "clients",
  "consents",
  "proposals",
  "executions",
  "schedules",
  "payout_triggers",
  "fee_assessments",
  "fee_collections",
  "costs",
  "capital",
  "llm_calls",
  "notifications",
  "ledger_outbox",
  "audit_log",
];

describe("db schema", () => {
  it("has every Section 4.4 table", () => {
    for (const t of PLAN_TABLES) expect(byName.has(t), t).toBe(true);
    expect(byName.has("network_config")).toBe(true);
  });

  it("never uses a float column", () => {
    for (const c of configs) {
      for (const col of c.columns) {
        expect(col.getSQLType(), `${c.name}.${col.name}`).not.toMatch(/real|double|float/i);
      }
    }
  });

  it("stores amounts as NUMERIC(30,0)", () => {
    const amounts: [string, string][] = [
      ["network_snapshots", "max_total_reward"],
      ["network_snapshots", "unreserved"],
      ["account_scans", "balance"],
      ["account_scan_segments", "loss_per_year"],
      ["clients", "allowance_cap"],
      ["clients", "allowance_remaining"],
      ["proposals", "stake"],
      ["proposals", "gain_day"],
      ["fee_assessments", "extra"],
      ["fee_assessments", "fee"],
      ["fee_collections", "amount"],
      ["costs", "amount"],
      ["capital", "amount"],
    ];
    for (const [table, column] of amounts) {
      const col = byName.get(table)?.columns.find((c) => c.name === column);
      expect(col?.getSQLType(), `${table}.${column}`).toBe("numeric(30, 0)");
    }
  });

  it("keys the outbox on the message id (idempotent submission)", () => {
    const pk = byName.get("ledger_outbox")?.columns.find((c) => c.primary);
    expect(pk?.name).toBe("msg_id");
  });

  it("allows one proposal per account per period and one collection per assessment", () => {
    expect(byName.get("proposals")?.indexes.map((i) => i.config.name)).toContain("proposals_pd_account_uq");
    expect(byName.get("fee_collections")?.primaryKeys[0]?.columns.map((c) => c.name)).toEqual([
      "assessment_id",
    ]);
  });

  it("indexes the holder dashboard's per-account reads and stores alerts once per account, kind and period", () => {
    const indexes = (t: string) => byName.get(t)?.indexes.map((i) => i.config.name) ?? [];
    expect(indexes("proposals")).toContain("proposals_account_pd_idx");
    expect(indexes("fee_assessments")).toContain("fee_assessments_account_pd_to_idx");
    expect(indexes("consents")).toContain("consents_account_ts_idx");
    expect(indexes("holder_alerts")).toEqual([
      "holder_alerts_account_kind_pd_uq",
      "holder_alerts_account_pd_idx",
    ]);
    expect(byName.get("holder_alert_state")?.columns.find((c) => c.primary)?.name).toBe("account_id");
  });
});
