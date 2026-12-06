import Fastify from "fastify";
import { describe, expect, it } from "vitest";
import type { HolderAlert } from "@restaker/core";
import { MemoryChallengeStore } from "../auth/challenge.ts";
import { registerAuthRoutes } from "../auth/routes.ts";
import { issueSessionToken } from "../auth/session.ts";
import { archivedAccountWithKey, ED25519_ACCOUNT, newEd25519, walletSign } from "../auth/test-support.ts";
import type {
  AcknowledgeResult,
  DashboardAlertRecord,
  DashboardClient,
  DashboardExecution,
  DashboardFeeAssessment,
  DashboardNextFee,
  DashboardProposal,
  DashboardStore,
} from "./routes.ts";
import { feeTotals, parseAlertId, registerDashboardRoutes, sessionVerifier } from "./routes.ts";

const SECRET = Buffer.from("test-session-secret-0123456789abcdef", "utf8");
// 2026-12-06 is period 20793.
const T0 = new Date("2026-12-06T12:00:00.000Z");
const PD = 20793;
const HBAR = 100_000_000n;
const A = ED25519_ACCOUNT; // 0.0.10223690
const B = "0.0.10928850";

/** In-memory rows for any number of accounts; each read keeps the asked account's rows. */
interface Rows {
  clients: DashboardClient[];
  proposals: DashboardProposal[];
  executions: DashboardExecution[];
  fees: DashboardFeeAssessment[];
  nextFees: DashboardNextFee[];
  alerts: DashboardAlertRecord[];
}

function memoryStore(rows: Rows, asked: string[] = []): DashboardStore {
  return {
    async client(id) {
      asked.push(id);
      return rows.clients.find((c) => c.accountId === id);
    },
    async currentProposal(id) {
      asked.push(id);
      return rows.proposals.find((p) => p.accountId === id);
    },
    async recentExecutions(id, q) {
      asked.push(id);
      return rows.executions.filter((e) => e.accountId === id && e.pd >= q.sincePd).slice(0, q.limit);
    },
    async feeAssessments(id, q) {
      asked.push(id);
      return rows.fees.filter((f) => f.accountId === id && f.pdTo >= q.sincePd);
    },
    async nextFee(id) {
      asked.push(id);
      return rows.nextFees.find((n) => n.accountId === id);
    },
    async alerts(id, q) {
      asked.push(id);
      return rows.alerts.filter((a) => a.accountId === id && a.alert.period >= q.sincePd).slice(0, q.limit);
    },
    async acknowledgeAlert(id, alertId, at): Promise<AcknowledgeResult> {
      asked.push(id);
      const row = rows.alerts.find((a) => a.id === alertId && a.accountId === id);
      if (!row) return "not-found";
      if (row.acknowledgedAt) return "already";
      row.acknowledgedAt = at;
      return "acknowledged";
    },
  };
}

function proposal(accountId: string, over: Partial<DashboardProposal> = {}): DashboardProposal {
  return {
    accountId,
    id: `pd${PD}-${accountId.replaceAll(".", "_")}`,
    pd: PD,
    fromNode: 5,
    toNode: 35,
    stake: 1_000_000n * HBAR,
    rFrom: 1_000n,
    rTo: 4_967n,
    gainDay: 39_670_000_000n,
    forfeit: 10_000_000_000n,
    algo: "wf-v1",
    snapshotSha: "a".repeat(64),
    state: "open",
    expiresAt: new Date("2026-12-06T23:45:00.000Z"),
    ...over,
  };
}

function execution(
  accountId: string,
  pd: number,
  over: Partial<DashboardExecution> = {},
): DashboardExecution {
  return {
    accountId,
    proposalId: `pd${pd}-${accountId.replaceAll(".", "_")}`,
    pd,
    fromNode: 3,
    toNode: 5,
    stake: 2_000_000n * HBAR,
    state: "executed",
    txId: `${accountId}-${pd * 86_400 + 3_600}-000000001`,
    result: "SUCCESS",
    confirmedPd: pd,
    path: "direct",
    ...over,
  };
}

function fee(
  accountId: string,
  n: number,
  over: Partial<DashboardFeeAssessment> = {},
): DashboardFeeAssessment {
  return {
    accountId,
    id: `fee_assessed:${accountId}:2026-${n}`,
    pdFrom: PD - 60 + n,
    pdTo: PD - 31 + n,
    extra: 160_000_000_000n,
    forfeitNet: 1_000_000n,
    fee: 23_999_850_000n,
    collection: null,
    ...over,
  };
}

const alertOf = (accountId: string, nodeId = 9): HolderAlert => ({
  id: `node-removed:${accountId}:${PD}`,
  accountId,
  kind: "node-removed",
  severity: "critical",
  period: PD,
  title: "Your node left the network",
  facts: {
    nodeId,
    nodeAccountId: "0.0.12",
    lastSeenPeriod: PD - 1,
    stakeHbar: 2_000_000n,
    networkRate: 4_967n,
    dailyLoss: 9_934_000_000n,
    pendingRewardForfeited: 1_234_567_890_123n,
  },
});

const record = (accountId: string, id: bigint, alert: HolderAlert): DashboardAlertRecord => ({
  accountId,
  id,
  acknowledgedAt: null,
  alert,
});

const client = (accountId: string, over: Partial<DashboardClient> = {}): DashboardClient => ({
  accountId,
  tier: "paid",
  status: "active",
  allowanceCap: 300_000_000_000n,
  allowanceRemaining: 276_000_150_000n,
  allowanceSeenAt: new Date("2026-12-06T00:30:00.000Z"),
  consent: { termsVersion: "2026-12", residencyDeclared: "CH", ts: new Date("2026-11-01T09:00:00.000Z") },
  ...over,
});

/** Two accounts, each with every kind of row. */
function twoAccounts(): Rows {
  return {
    clients: [
      client(A),
      client(B, {
        tier: "free",
        status: "onboarding",
        allowanceCap: 0n,
        allowanceRemaining: null,
        allowanceSeenAt: null,
        consent: null,
      }),
    ],
    proposals: [proposal(A), proposal(B, { toNode: 21, stake: 7n * HBAR })],
    executions: [
      execution(A, PD - 3),
      execution(A, PD - 40, { result: "INSUFFICIENT_PAYER_BALANCE", confirmedPd: null, state: "failed" }),
      execution(B, PD - 5, { path: "manual" }),
    ],
    fees: [
      fee(A, 2),
      fee(A, 1, {
        collection: {
          txId: "0.0.778000999-1796000000-000000000",
          amount: 23_999_850_000n,
          method: "allowance",
          result: "SUCCESS",
        },
      }),
      fee(B, 1, { fee: 5n }),
    ],
    nextFees: [{ accountId: A, assessmentId: fee(A, 2).id, fee: 23_999_850_000n, pdTo: PD - 29 }],
    alerts: [record(A, 11n, alertOf(A)), record(B, 12n, alertOf(B, 77))],
  };
}

function server(store: DashboardStore, at: Date = T0) {
  const app = Fastify();
  registerDashboardRoutes(app, { store, verifySession: sessionVerifier(SECRET), now: () => at });
  return app;
}

const tokenFor = (accountId: string, now = T0) => issueSessionToken(accountId, { secret: SECRET, now }).token;

const get = (
  app: ReturnType<typeof server>,
  headers: Record<string, string> = {},
  url = "/v1/me/dashboard",
) => app.inject({ method: "GET", url, headers });

describe("GET /v1/me/dashboard authentication", () => {
  it("answers 401 without a session token and asks for one", async () => {
    const asked: string[] = [];
    const res = await get(server(memoryStore(twoAccounts(), asked)));
    expect(res.statusCode).toBe(401);
    expect(res.headers["cache-control"]).toBe("no-store");
    expect(res.headers["www-authenticate"]).toMatch(/^Bearer /);
    expect(res.json()).toMatchObject({ error: "unauthorized" });
    expect(asked).toEqual([]);
  });

  it("answers 401 to a token that is not a valid session", async () => {
    const other = Buffer.from("another-secret-of-enough-length-000000", "utf8");
    const forged = issueSessionToken(A, { secret: other, now: T0 }).token;
    const expired = tokenFor(A, new Date(T0.getTime() - 13 * 3_600_000));
    const cases: [Record<string, string>, string][] = [
      [{ authorization: `Bearer ${forged}` }, "bad_token_signature"],
      [{ authorization: `Bearer ${expired}` }, "token_expired"],
      [{ authorization: "Bearer v1.abc" }, "malformed_token"],
      [{ authorization: `Basic ${tokenFor(A)}` }, "unauthorized"],
      [{ authorization: tokenFor(A) }, "unauthorized"],
      [{ authorization: "Bearer " }, "unauthorized"],
    ];
    const asked: string[] = [];
    const app = server(memoryStore(twoAccounts(), asked));
    for (const [headers, error] of cases) {
      const res = await get(app, headers);
      expect(res.statusCode, error).toBe(401);
      expect(res.json(), error).toMatchObject({ error });
    }
    expect(asked).toEqual([]);
  });

  it("ignores any account named in the URL: the session decides", async () => {
    const asked: string[] = [];
    const res = await get(
      server(memoryStore(twoAccounts(), asked)),
      { authorization: `Bearer ${tokenFor(A)}` },
      `/v1/me/dashboard?accountId=${B}`,
    );
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ accountId: A });
    expect(new Set(asked)).toEqual(new Set([A]));
  });

  it("accepts a token from a real wallet sign-in (challenge, signature, verify)", async () => {
    const key = newEd25519();
    const app = Fastify();
    registerAuthRoutes(app, {
      domain: "restaker.app",
      network: "mainnet",
      sessionSecret: SECRET,
      store: new MemoryChallengeStore({ now: () => T0 }),
      now: () => T0,
      loadAccount: async () => archivedAccountWithKey(A, { _type: "ED25519", key: key.hex }),
    });
    registerDashboardRoutes(app, {
      store: memoryStore(twoAccounts()),
      verifySession: sessionVerifier(SECRET),
      now: () => T0,
    });
    const c = await app.inject({ method: "POST", url: "/v1/auth/challenge", payload: { accountId: A } });
    const { challengeId, message } = c.json<{ challengeId: string; message: string }>();
    const v = await app.inject({
      method: "POST",
      url: "/v1/auth/verify",
      payload: { challengeId, signature: walletSign(key, message), message },
    });
    expect(v.statusCode).toBe(200);
    const { token } = v.json<{ token: string }>();
    const res = await app.inject({
      method: "GET",
      url: "/v1/me/dashboard",
      headers: { authorization: `Bearer ${token}` },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ accountId: A, tier: "paid" });
  });
});

describe("GET /v1/me/dashboard content", () => {
  it("returns the session account's tier, proposal, executions, fees, allowance and alerts", async () => {
    const res = await get(server(memoryStore(twoAccounts())), { authorization: `Bearer ${tokenFor(A)}` });
    expect(res.statusCode).toBe(200);
    expect(res.headers["cache-control"]).toBe("no-store");
    const p = proposal(A);
    expect(res.json()).toEqual({
      accountId: A,
      asOf: "2026-12-06T12:00:00.000Z",
      period: PD,
      tier: "paid",
      status: "active",
      consent: { termsVersion: "2026-12", residencyDeclared: "CH", ts: "2026-11-01T09:00:00.000Z" },
      proposal: {
        id: p.id,
        pd: PD,
        fromNode: 5,
        toNode: 35,
        stake: "100000000000000",
        rFrom: "1000",
        rTo: "4967",
        gainDay: "39670000000",
        forfeit: "10000000000",
        algo: "wf-v1",
        snapshotSha: "a".repeat(64),
        state: "open",
        expiresAt: "2026-12-06T23:45:00.000Z",
        signable: true,
        txPath: `/v1/proposals/${p.id}/tx`,
      },
      executions: [
        {
          proposalId: `pd${PD - 3}-0_0_10223690`,
          pd: PD - 3,
          fromNode: 3,
          toNode: 5,
          stake: "200000000000000",
          state: "executed",
          txId: `${A}-${(PD - 3) * 86_400 + 3_600}-000000001`,
          result: "SUCCESS",
          confirmedPd: PD - 3,
          path: "direct",
        },
        {
          proposalId: `pd${PD - 40}-0_0_10223690`,
          pd: PD - 40,
          fromNode: 3,
          toNode: 5,
          stake: "200000000000000",
          state: "failed",
          txId: `${A}-${(PD - 40) * 86_400 + 3_600}-000000001`,
          result: "INSUFFICIENT_PAYER_BALANCE",
          confirmedPd: null,
          path: "direct",
        },
      ],
      fees: {
        assessed: "47999700000",
        collected: "23999850000",
        unpaid: "23999850000",
        assessments: [
          {
            id: `fee_assessed:${A}:2026-2`,
            pdFrom: PD - 58,
            pdTo: PD - 29,
            extra: "160000000000",
            forfeitNet: "1000000",
            fee: "23999850000",
            collection: null,
          },
          {
            id: `fee_assessed:${A}:2026-1`,
            pdFrom: PD - 59,
            pdTo: PD - 30,
            extra: "160000000000",
            forfeitNet: "1000000",
            fee: "23999850000",
            collection: {
              txId: "0.0.778000999-1796000000-000000000",
              amount: "23999850000",
              method: "allowance",
              result: "SUCCESS",
            },
          },
        ],
      },
      allowance: {
        cap: "300000000000",
        remaining: "276000150000",
        seenAt: "2026-12-06T00:30:00.000Z",
        nextFee: { assessmentId: `fee_assessed:${A}:2026-2`, fee: "23999850000", pdTo: PD - 29 },
      },
      alerts: [
        {
          id: "11",
          acknowledgedAt: null,
          alert: {
            id: `node-removed:${A}:${PD}`,
            accountId: A,
            kind: "node-removed",
            severity: "critical",
            period: PD,
            title: "Your node left the network",
            facts: {
              nodeId: 9,
              nodeAccountId: "0.0.12",
              lastSeenPeriod: PD - 1,
              stakeHbar: "2000000",
              networkRate: "4967",
              dailyLoss: "9934000000",
              pendingRewardForfeited: "1234567890123",
            },
          },
        },
      ],
    });
  });

  it("never sends the consent's IP country, even if the store passes one through", async () => {
    const rows = twoAccounts();
    const leaky = client(A);
    rows.clients = [
      { ...leaky, consent: { ...leaky.consent, ipCountry: "PL" } as DashboardClient["consent"] },
    ];
    const res = await get(server(memoryStore(rows)), { authorization: `Bearer ${tokenFor(A)}` });
    expect(res.json()).toMatchObject({ consent: { termsVersion: "2026-12", residencyDeclared: "CH" } });
    expect(res.body).not.toContain("ipCountry");
    expect(res.body).not.toContain('"PL"');
  });

  it("never returns another account's data: each session sees only its own rows", async () => {
    const rows = twoAccounts();
    const app = server(memoryStore(rows));
    const a = await get(app, { authorization: `Bearer ${tokenFor(A)}` });
    const b = await get(app, { authorization: `Bearer ${tokenFor(B)}` });
    expect(a.body).not.toContain(B);
    expect(a.body).not.toContain("0_0_10928850");
    expect(b.body).not.toContain(A);
    expect(b.body).not.toContain("0_0_10223690");
    expect(b.json()).toMatchObject({
      accountId: B,
      tier: "free",
      status: "onboarding",
      proposal: { toNode: 21, stake: "700000000" },
      executions: [{ path: "manual", pd: PD - 5 }],
      fees: { assessed: "5", collected: "0", unpaid: "5" },
      consent: null,
      allowance: { cap: "0", remaining: null, seenAt: null, nextFee: null },
      alerts: [{ id: "12", acknowledgedAt: null, alert: { facts: { nodeId: 77 } } }],
    });
  });

  it("drops rows of another account even if the store returns them", async () => {
    const rows = twoAccounts();
    const leaky: DashboardStore = {
      client: async () => rows.clients[1],
      currentProposal: async () => proposal(B),
      recentExecutions: async () => rows.executions,
      feeAssessments: async () => rows.fees,
      nextFee: async () => ({ accountId: B, assessmentId: "x", fee: 5n, pdTo: PD }),
      // Row 13 is filed under A but carries B's alert: dropped as well.
      alerts: async () => [...rows.alerts, record(A, 13n, alertOf(B))],
      acknowledgeAlert: async () => "not-found",
    };
    const res = await get(server(leaky), { authorization: `Bearer ${tokenFor(A)}` });
    expect(res.statusCode).toBe(200);
    expect(res.body).not.toContain(B);
    expect(res.body).not.toContain("0_0_10928850");
    const body = res.json<{ executions: unknown[]; fees: { assessments: unknown[] }; alerts: unknown[] }>();
    expect(body).toMatchObject({ tier: null, status: null, consent: null, proposal: null, allowance: null });
    expect(body.executions).toHaveLength(2);
    expect(body.fees.assessments).toHaveLength(2);
    expect(body.alerts).toEqual([expect.objectContaining({ id: "11" })]);
  });

  it("shows an account with no client row as tier null and empty lists", async () => {
    const res = await get(server(memoryStore(twoAccounts())), {
      authorization: `Bearer ${tokenFor("0.0.42")}`,
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      accountId: "0.0.42",
      asOf: T0.toISOString(),
      period: PD,
      tier: null,
      status: null,
      consent: null,
      proposal: null,
      executions: [],
      fees: { assessed: "0", collected: "0", unpaid: "0", assessments: [] },
      allowance: null,
      alerts: [],
    });
  });

  it("shows a client never seen by the allowance watcher with null remaining and seenAt", async () => {
    const rows = twoAccounts();
    rows.clients = [client(A, { allowanceCap: null, allowanceRemaining: null, allowanceSeenAt: null })];
    rows.nextFees = [];
    const body = (
      await get(server(memoryStore(rows)), { authorization: `Bearer ${tokenFor(A)}` })
    ).json<object>();
    expect(body).toMatchObject({
      tier: "paid",
      allowance: { cap: null, remaining: null, seenAt: null, nextFee: null },
    });
  });

  it("marks the proposal not signable after 23:45 UTC, once expired, and hides closed proposals", async () => {
    const at = (iso: string, p: DashboardProposal) =>
      get(server(memoryStore({ ...twoAccounts(), proposals: [p] }), new Date(iso)), {
        authorization: `Bearer ${tokenFor(A, new Date(iso))}`,
      }).then((r) => r.json<{ proposal: { signable: boolean; state: string } | null }>().proposal);
    expect((await at("2026-12-06T23:44:59.000Z", proposal(A)))?.signable).toBe(true);
    expect(
      (await at("2026-12-06T23:45:00.000Z", proposal(A, { expiresAt: new Date("2026-12-07T00:00:00Z") })))
        ?.signable,
    ).toBe(false);
    expect(
      (await at("2026-12-06T13:00:00.000Z", proposal(A, { expiresAt: new Date("2026-12-06T12:59:00Z") })))
        ?.signable,
    ).toBe(false);
    expect(await at("2026-12-06T13:00:00.000Z", proposal(A, { state: "signed" }))).toMatchObject({
      state: "signed",
      signable: true,
    });
    expect(await at("2026-12-06T13:00:00.000Z", proposal(A, { state: "executed" }))).toBeNull();
  });

  it("asks the store for 90 days of executions and alerts and 365 days of fees", async () => {
    const seen: unknown[] = [];
    const full = memoryStore(twoAccounts());
    const store: DashboardStore = {
      ...full,
      recentExecutions: async (id, q) => {
        seen.push(["executions", q]);
        return full.recentExecutions(id, q);
      },
      feeAssessments: async (id, q) => {
        seen.push(["fees", q]);
        return full.feeAssessments(id, q);
      },
      alerts: async (id, q) => {
        seen.push(["alerts", q]);
        return full.alerts(id, q);
      },
    };
    await get(server(store), { authorization: `Bearer ${tokenFor(A)}` });
    expect(seen).toEqual([
      ["executions", { sincePd: PD - 90, limit: 20 }],
      ["fees", { sincePd: PD - 365 }],
      ["alerts", { sincePd: PD - 90, limit: 50 }],
    ]);
  });

  it("answers 503 when the store fails", async () => {
    const store: DashboardStore = {
      ...memoryStore(twoAccounts()),
      feeAssessments: async () => {
        throw new Error("connection refused");
      },
    };
    const res = await get(server(store), { authorization: `Bearer ${tokenFor(A)}` });
    expect(res.statusCode).toBe(503);
    expect(res.json()).toEqual({ error: "state_unavailable" });
  });
});

const ack = (app: ReturnType<typeof server>, id: string, headers: Record<string, string> = {}) =>
  app.inject({ method: "POST", url: `/v1/me/alerts/${id}/ack`, headers });

describe("POST /v1/me/alerts/:id/ack", () => {
  it("answers 401 without a valid session and touches nothing", async () => {
    const asked: string[] = [];
    const rows = twoAccounts();
    const app = server(memoryStore(rows, asked));
    const none = await ack(app, "11");
    expect(none.statusCode).toBe(401);
    expect(none.headers["cache-control"]).toBe("no-store");
    expect(none.headers["www-authenticate"]).toMatch(/^Bearer /);
    const expired = tokenFor(A, new Date(T0.getTime() - 13 * 3_600_000));
    const bad = await ack(app, "11", { authorization: `Bearer ${expired}` });
    expect(bad.statusCode).toBe(401);
    expect(bad.json()).toMatchObject({ error: "token_expired" });
    expect(asked).toEqual([]);
    expect(rows.alerts[0]?.acknowledgedAt).toBeNull();
  });

  it("acknowledges the session account's alert once, then says it already was", async () => {
    const rows = twoAccounts();
    const app = server(memoryStore(rows));
    const auth = { authorization: `Bearer ${tokenFor(A)}` };
    const first = await ack(app, "11", auth);
    expect(first.statusCode).toBe(200);
    expect(first.headers["cache-control"]).toBe("no-store");
    expect(first.json()).toEqual({ status: "acknowledged" });
    expect(rows.alerts[0]?.acknowledgedAt).toEqual(T0);
    const again = await ack(app, "11", auth);
    expect(again.statusCode).toBe(200);
    expect(again.json()).toEqual({ status: "already" });
    const dash = await get(app, auth);
    expect(dash.json()).toMatchObject({ alerts: [{ id: "11", acknowledgedAt: T0.toISOString() }] });
  });

  it("answers 404 for another account's alert id and leaves it unacknowledged", async () => {
    const asked: string[] = [];
    const rows = twoAccounts();
    const res = await ack(server(memoryStore(rows, asked)), "12", { authorization: `Bearer ${tokenFor(A)}` });
    expect(res.statusCode).toBe(404);
    expect(res.headers["cache-control"]).toBe("no-store");
    expect(res.json()).toMatchObject({ error: "not_found" });
    expect(res.body).not.toContain(B);
    expect(asked).toEqual([A]);
    expect(rows.alerts.find((a) => a.id === 12n)?.acknowledgedAt).toBeNull();
  });

  it("answers 404 for ids that cannot name an alert, without asking the store", async () => {
    const asked: string[] = [];
    const app = server(memoryStore(twoAccounts(), asked));
    const auth = { authorization: `Bearer ${tokenFor(A)}` };
    for (const id of ["0", "-1", "011", "1.5", "abc", "1e3", "9223372036854775808", "99999999999999999999"]) {
      const res = await ack(app, encodeURIComponent(id), auth);
      expect(res.statusCode, id).toBe(404);
    }
    expect((await ack(app, "404", auth)).statusCode).toBe(404);
    expect(asked).toEqual([A]);
  });

  it("answers 503 when the store fails", async () => {
    const store: DashboardStore = {
      ...memoryStore(twoAccounts()),
      acknowledgeAlert: async () => {
        throw new Error("connection refused");
      },
    };
    const res = await ack(server(store), "11", { authorization: `Bearer ${tokenFor(A)}` });
    expect(res.statusCode).toBe(503);
    expect(res.json()).toEqual({ error: "state_unavailable" });
  });
});

describe("parseAlertId", () => {
  it("accepts positive int8 decimals only", () => {
    expect(parseAlertId("1")).toBe(1n);
    expect(parseAlertId("9223372036854775807")).toBe(9_223_372_036_854_775_807n);
    expect(parseAlertId("9223372036854775808")).toBeUndefined();
    expect(parseAlertId("0")).toBeUndefined();
    expect(parseAlertId("01")).toBeUndefined();
    expect(parseAlertId(" 1")).toBeUndefined();
  });
});

describe("feeTotals", () => {
  it("counts only successful collections and positive unpaid fees", () => {
    const pending = { txId: "t", amount: 7n, method: "allowance" as const, result: "PENDING" };
    expect(
      feeTotals([
        fee(A, 1, { fee: 10n, collection: { ...pending, amount: 9n, method: "invoice", result: "SUCCESS" } }),
        fee(A, 2, { fee: 7n, collection: pending }),
        fee(A, 3, { fee: 0n }),
        fee(A, 4, { fee: 3n, collection: { ...pending, result: "INSUFFICIENT_ACCOUNT_BALANCE" } }),
      ]),
    ).toEqual({ assessed: 20n, collected: 9n, unpaid: 10n });
  });
});
