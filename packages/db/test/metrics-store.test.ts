import { and, eq, inArray, like } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  clientMix,
  costTotals,
  executedMoves,
  feeCohort,
  latestRemovedNodeStake,
  ledgerOutboxForMetrics,
  proposalStats,
  txValidStartSeconds,
} from "../src/metrics-store.ts";
import { migrateDatabase } from "../src/migrate.ts";
import {
  accountScans,
  auditLog,
  clients,
  costs,
  executions,
  feeAssessments,
  feeCollections,
  ledgerOutbox,
  proposals,
} from "../src/schema.ts";
import { createDb } from "../src/store.ts";

const ownerUrl = process.env["TEST_MIGRATION_DATABASE_URL"];
const appUrl = process.env["TEST_DATABASE_URL"];

// Accounts, periods, ids and a scan ID that no other test uses. The scan ID stays below
// scans.test.ts's, so it is never anyone's "latest scan".
const acct = (n: number) => `0.0.99737${String(n).padStart(3, "0")}`;
const ACCOUNTS = Array.from({ length: 8 }, (_, i) => acct(i + 1));
const PD = 99_373;
const SCAN = 7_000_000_000_371n;
const PREFIX = "test-metrics-store:";
const HBAR = 100_000_000n;
const T0 = new Date("2026-12-06T00:10:00.000Z");
const t0 = Math.floor(T0.getTime() / 1000);

describe("txValidStartSeconds", () => {
  it("reads the valid-start seconds of both transaction ID forms", () => {
    expect(txValidStartSeconds("0.0.1234-1796515200-000000001")).toBe(1_796_515_200);
    expect(txValidStartSeconds("0.0.1234@1796515200.000000001")).toBe(1_796_515_200);
    expect(txValidStartSeconds("0.0.1234-1796515200-000000001?scheduled")).toBe(1_796_515_200);
    expect(txValidStartSeconds("nonsense")).toBeNull();
  });
});

describe.skipIf(!ownerUrl || !appUrl)("weekly metrics store (live database)", () => {
  let conn: ReturnType<typeof createDb>;
  let owner: ReturnType<typeof createDb>;
  const proposalIds = Array.from({ length: 7 }, (_, i) => `${PREFIX}p${i + 1}`);
  const assessmentIds = Array.from({ length: 4 }, (_, i) => `${PREFIX}a${i + 1}`);

  const clean = async () => {
    await conn.db.delete(feeCollections).where(inArray(feeCollections.assessmentId, assessmentIds));
    await conn.db.delete(feeAssessments).where(inArray(feeAssessments.id, assessmentIds));
    await conn.db.delete(executions).where(inArray(executions.proposalId, proposalIds));
    await conn.db.delete(proposals).where(inArray(proposals.accountId, ACCOUNTS));
    await conn.db.delete(accountScans).where(eq(accountScans.scanId, SCAN));
    await conn.db.delete(costs).where(like(costs.id, `${PREFIX}%`));
    await conn.db.delete(ledgerOutbox).where(like(ledgerOutbox.msgId, `${PREFIX}%`));
    // audit_log is insert-only for the application role: the owner cleans up.
    await owner.db
      .delete(auditLog)
      .where(and(eq(auditLog.entity, "proposal"), inArray(auditLog.entityId, proposalIds)));
    await conn.db.delete(clients).where(inArray(clients.accountId, ACCOUNTS));
  };

  beforeAll(async () => {
    await migrateDatabase(ownerUrl ?? "");
    conn = createDb(appUrl ?? "");
    owner = createDb(ownerUrl ?? "");
    await clean();

    // Clients: 1–5 free, 6–7 paid, 8 paid and offboarded; 1 onboarding, the rest active.
    await conn.db.insert(clients).values(
      ACCOUNTS.map((accountId, i) => ({
        accountId,
        tier: i < 5 ? ("free" as const) : ("paid" as const),
        walletKind: "hashpack" as const,
        status: i === 0 ? ("onboarding" as const) : i === 7 ? ("offboarded" as const) : ("active" as const),
      })),
    );
    // The scan holds 1–4 and 6–8 (5 is below the crawl minimum): removed 1, 2, 6, 8; over-cap 3; fine 4, 7.
    const seg = ["removed", "removed", "over-cap", "fine", null, "removed", "fine", "removed"] as const;
    await conn.db.insert(accountScans).values(
      ACCOUNTS.flatMap((accountId, i) => {
        const segment = seg[i];
        if (!segment) return [];
        return [
          {
            scanId: SCAN,
            accountId,
            balance: BigInt(i + 1) * 1_000n * HBAR,
            stakedNodeId: segment === "removed" ? 27 + (i % 2) : 3,
            declineReward: false,
            segment,
          },
        ];
      }),
    );

    // Proposals of PD..PD + 3, and one (p7) outside the range.
    const states = ["executed", "executed", "executed", "expired", "open", "executed", "executed"] as const;
    const pds = [PD, PD + 1, PD + 2, PD, PD + 3, PD + 3, PD + 20];
    await conn.db.insert(proposals).values(
      proposalIds.map((id, i) => ({
        id,
        pd: pds[i] ?? PD,
        accountId: ACCOUNTS[i] ?? "",
        fromNode: 27,
        toNode: 3,
        stake: BigInt(i + 1) * 1_000n * HBAR,
        rFrom: 0n,
        rTo: 4_967n,
        gainDay: 0n,
        forfeit: 0n,
        algo: "wf-v1.0.0",
        snapshotSha: "a".repeat(64),
        state: states[i] ?? "open",
        expiresAt: T0,
      })),
    );
    const txAt = (seconds: number, n: number) => `${acct(99)}-${seconds}-${String(n).padStart(9, "0")}`;
    await conn.db.insert(executions).values([
      // p1: signed 10 minutes after creation, same day. p2: two hours, landed the next day.
      {
        proposalId: proposalIds[0] ?? "",
        txId: txAt(t0 + 600, 1),
        result: "SUCCESS",
        confirmedPd: PD,
        path: "direct",
      },
      {
        proposalId: proposalIds[1] ?? "",
        txId: txAt(t0 + 7_200, 2),
        result: "SUCCESS",
        confirmedPd: PD + 2,
        path: "schedule",
      },
      // p3: the holder moved by hand: not a signature of ours.
      {
        proposalId: proposalIds[2] ?? "",
        txId: txAt(t0, 3),
        result: "SUCCESS",
        confirmedPd: PD + 2,
        path: "manual",
      },
      // p6: no audit entry, so no seconds.
      {
        proposalId: proposalIds[5] ?? "",
        txId: txAt(t0, 6),
        result: "SUCCESS",
        confirmedPd: PD + 3,
        path: "direct",
      },
      // p7: outside the range.
      {
        proposalId: proposalIds[6] ?? "",
        txId: txAt(t0, 7),
        result: "SUCCESS",
        confirmedPd: PD + 20,
        path: "direct",
      },
    ]);
    await conn.db.insert(auditLog).values(
      [0, 1, 2].map((i) => ({
        at: T0,
        actor: "test-metrics-store",
        entity: "proposal",
        entityId: proposalIds[i] ?? "",
        action: "create",
      })),
    );

    // Fees: a1 1,000 collected; a2 500 pending; a3 fee 0; a4 after the cut-off; a1..a3 of client 1..3.
    const fees = [1_000n, 500n, 0n, 9_000n];
    await conn.db.insert(feeAssessments).values(
      assessmentIds.map((id, i) => ({
        id,
        accountId: ACCOUNTS[i] ?? "",
        pdFrom: PD - 30,
        pdTo: i === 3 ? PD + 30 : PD + i,
        extra: 10_000n,
        forfeitNet: 0n,
        fee: fees[i] ?? 0n,
        basisHashes: ["b".repeat(64)],
      })),
    );
    await conn.db.insert(feeCollections).values([
      {
        assessmentId: assessmentIds[0] ?? "",
        txId: txAt(t0, 11),
        amount: 1_000n,
        method: "allowance",
        result: "SUCCESS",
      },
      {
        assessmentId: assessmentIds[1] ?? "",
        txId: txAt(t0, 12),
        amount: 500n,
        method: "allowance",
        result: "PENDING",
      },
    ]);

    await conn.db.insert(costs).values([
      { id: `${PREFIX}c1`, kind: "hcs", amount: 100n, currency: "tinybar", pd: PD },
      { id: `${PREFIX}c2`, kind: "hcs", amount: 23n, currency: "tinybar", pd: PD + 1 },
      { id: `${PREFIX}c3`, kind: "hedera_fee", amount: 50n, currency: "tinybar", pd: PD + 1 },
      { id: `${PREFIX}c4`, kind: "x402_inference", amount: 7n, currency: "usd_micros", pd: PD + 2 },
      { id: `${PREFIX}c5`, kind: "hcs", amount: 999n, currency: "tinybar", pd: PD + 20 },
    ]);

    await conn.db.insert(ledgerOutbox).values([
      { msgId: `${PREFIX}1`, payload: "one", state: "pending" },
      { msgId: `${PREFIX}2`, payload: "two", state: "confirmed", topicSeq: 2n },
      { msgId: `${PREFIX}3`, payload: "three", state: "failed" },
      { msgId: `${PREFIX}4`, payload: "four", state: "submitted" },
    ]);
  });

  afterAll(async () => {
    await clean();
    await conn.close();
    await owner.close();
  });

  it("counts clients by tier and status, and by crawl segment and tier", async () => {
    const mix = await clientMix(conn.db, { accounts: ACCOUNTS, scanId: SCAN });
    expect(mix.byTierStatus).toEqual([
      { tier: "free", status: "onboarding", clients: 1 },
      { tier: "free", status: "active", clients: 4 },
      { tier: "paid", status: "active", clients: 2 },
      { tier: "paid", status: "offboarded", clients: 1 },
    ]);
    expect(mix.scanId).toBe(SCAN);
    // Offboarded client 8 is left out; client 5 is not in the scan.
    expect(new Set(mix.bySegmentTier.map((r) => JSON.stringify(r)))).toEqual(
      new Set(
        [
          { segment: "removed", tier: "free", clients: 2 },
          { segment: "over-cap", tier: "free", clients: 1 },
          { segment: "fine", tier: "free", clients: 1 },
          { segment: null, tier: "free", clients: 1 },
          { segment: "removed", tier: "paid", clients: 1 },
          { segment: "fine", tier: "paid", clients: 1 },
        ].map((r) => JSON.stringify(r)),
      ),
    );
    expect(await clientMix(conn.db, { accounts: [] })).toEqual({
      byTierStatus: [],
      scanId: null,
      bySegmentTier: [],
    });
  });

  it("counts proposals by state and gives signing samples without any id", async () => {
    const s = await proposalStats(conn.db, PD, PD + 3);
    expect(s.byState).toEqual([
      { state: "open", proposals: 1 },
      { state: "executed", proposals: 4 },
      { state: "expired", proposals: 1 },
    ]);
    // p1 (same day, 600 s), p2 (two periods later, 7,200 s), p6 (no audit entry); p3 is manual.
    expect(s.signing).toEqual([
      { lagPeriods: 0, signSeconds: null },
      { lagPeriods: 0, signSeconds: 600 },
      { lagPeriods: 1, signSeconds: 7_200 },
    ]);
  });

  it("sums successful moves by path and the fee cohort", async () => {
    expect(await executedMoves(conn.db, PD, PD + 3)).toEqual({
      byPath: [
        { path: "direct", moves: 2, stake: 7_000n * HBAR },
        { path: "schedule", moves: 1, stake: 2_000n * HBAR },
        { path: "manual", moves: 1, stake: 3_000n * HBAR },
      ],
    });
    expect(await feeCohort(conn.db, PD + 3, { accounts: ACCOUNTS })).toEqual({
      assessments: 2,
      assessedFee: 1_500n,
      collected: 1,
      collectedFee: 1_000n,
      pending: 1,
      failed: 0,
    });
    expect(await feeCohort(conn.db, PD, { accounts: ACCOUNTS })).toMatchObject({
      assessments: 1,
      pending: 0,
    });
  });

  it("totals costs by kind and currency within the periods", async () => {
    expect(await costTotals(conn.db, PD, PD + 3)).toEqual([
      { kind: "hcs", currency: "tinybar", entries: 2, amount: 123n },
      { kind: "hedera_fee", currency: "tinybar", entries: 1, amount: 50n },
      { kind: "x402_inference", currency: "usd_micros", entries: 1, amount: 7n },
    ]);
  });

  it("reads removed-node stake of a scan and the non-failed outbox", async () => {
    expect(await latestRemovedNodeStake(conn.db, SCAN)).toEqual({
      scanId: SCAN,
      nodes: 2,
      accounts: 4,
      balance: (1_000n + 2_000n + 6_000n + 8_000n) * HBAR,
    });
    const { rows, failed } = await ledgerOutboxForMetrics(conn.db);
    const mine = rows.filter((r) => r.msgId.startsWith(PREFIX));
    expect(mine).toEqual([
      { msgId: `${PREFIX}2`, payload: "two", state: "confirmed", topicSeq: 2n },
      { msgId: `${PREFIX}1`, payload: "one", state: "pending", topicSeq: null },
      { msgId: `${PREFIX}4`, payload: "four", state: "submitted", topicSeq: null },
    ]);
    expect(failed).toBeGreaterThanOrEqual(1);
  });
});
