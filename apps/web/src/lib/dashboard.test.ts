import { describe, expect, it } from "vitest";
import type { HolderAlert } from "@restaker/core";
import type { DashboardAlert, Fetch } from "./dashboard.ts";
import {
  DashboardParseError,
  acknowledgeAlert,
  alertFacts,
  fetchDashboard,
  isUrgent,
  parseChallenge,
  parseDashboard,
  parseHolderAlert,
  parseSession,
  completeSignIn,
  requestChallenge,
  sortAlerts,
} from "./dashboard.ts";

const A = "0.0.10223690";

/** A GET /v1/me/dashboard body as the API's toWire produces it (apps/api/src/dashboard/routes.test.ts). */
function wire(): Record<string, unknown> {
  return {
    accountId: A,
    asOf: "2026-12-06T12:00:00.000Z",
    period: 20793,
    tier: "paid",
    status: "active",
    consent: { termsVersion: "2026-12", residencyDeclared: "CH", ts: "2026-11-01T09:00:00.000Z" },
    proposal: {
      id: "pd20793-0_0_10223690",
      pd: 20793,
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
      txPath: "/v1/proposals/pd20793-0_0_10223690/tx",
    },
    executions: [
      {
        proposalId: "pd20753-0_0_10223690",
        pd: 20753,
        fromNode: null,
        toNode: 5,
        stake: "200000000000000",
        state: "failed",
        txId: "0.0.10223690-1793066400-000000001",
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
          id: "fee_assessed:0.0.10223690:2026-1",
          pdFrom: 20734,
          pdTo: 20763,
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
      nextFee: { assessmentId: "x", fee: "23999850000", pdTo: 20764 },
    },
    alerts: [
      {
        id: "11",
        acknowledgedAt: null,
        alert: {
          id: "node-removed:0.0.10223690:20793",
          accountId: A,
          kind: "node-removed",
          severity: "critical",
          period: 20793,
          title: "Your node left the network",
          facts: {
            nodeId: 9,
            nodeAccountId: "0.0.12",
            lastSeenPeriod: 20792,
            stakeHbar: "2000000",
            networkRate: "4967",
            dailyLoss: "9934000000",
            pendingRewardForfeited: "1234567890123",
          },
        },
      },
    ],
  };
}

/** One wire alert of each kind (core HolderAlert through toWire). */
const WIRE_ALERTS: Record<string, unknown>[] = [
  {
    id: "node-over-cap:0.0.10223690:20790",
    accountId: A,
    kind: "node-over-cap",
    severity: "warning",
    period: 20790,
    title: "Your node is over its stake cap",
    facts: {
      nodeId: 5,
      nodeAccountId: "0.0.8",
      stakeRewarded: "4500000000000000",
      maxStake: "4500000000000000",
      rate: "3000",
      networkRate: "4967",
      stakeHbar: "2000000",
      dailyLoss: "3934000000",
    },
  },
  {
    id: "node-near-cap:0.0.10223690:20790",
    accountId: A,
    kind: "node-near-cap",
    severity: "watch",
    period: 20790,
    title: "Your node is nearly full",
    facts: {
      nodeId: 5,
      nodeAccountId: "0.0.8",
      stakeRewarded: "4400000000000000",
      maxStake: "4500000000000000",
      fillBps: "9777",
      headroom: "100000000000000",
      bufferBps: "200",
    },
  },
  {
    id: "node-changed:0.0.10223690:20791",
    accountId: A,
    kind: "node-changed",
    severity: "info",
    period: 20791,
    title: "Your node's details changed",
    facts: { nodeId: 5, events: [{ nodeId: 5, period: 20791, kind: "updated", fields: ["description"] }] },
  },
  {
    id: "stale:0.0.10223690:20791",
    accountId: A,
    kind: "stale",
    severity: "warning",
    period: 20791,
    title: "No reward payout for 330 days",
    facts: {
      nodeId: 5,
      threshold: 330,
      unpaidDays: 330,
      stakePeriodStart: 20461,
      forfeitStartsPeriod: 20826,
      daysUntilForfeit: 35,
      pendingReward: "98765432100",
    },
  },
  {
    id: "recovered:0.0.10223690:20792",
    accountId: A,
    kind: "recovered",
    severity: "info",
    period: 20792,
    title: "Your node pays the full rate again",
    facts: {
      nodeId: 5,
      nodeAccountId: "0.0.8",
      stakeRewarded: "4400000000000000",
      maxStake: "4500000000000000",
      rate: "4967",
      networkRate: "4967",
      nearCap: true,
    },
  },
];

describe("parseDashboard", () => {
  it("restores every amount as an exact bigint", () => {
    const d = parseDashboard(wire());
    expect(d.tier).toBe("paid");
    expect(d.proposal?.stake).toBe(100_000_000_000_000n);
    expect(d.proposal?.txPath).toBe("/v1/proposals/pd20793-0_0_10223690/tx");
    expect(d.executions[0]).toMatchObject({ fromNode: null, confirmedPd: null, stake: 200_000_000_000_000n });
    expect(d.fees).toMatchObject({
      assessed: 47_999_700_000n,
      collected: 23_999_850_000n,
      unpaid: 23_999_850_000n,
    });
    expect(d.fees.assessments[0]?.collection?.amount).toBe(23_999_850_000n);
    expect(d.consent).toEqual({
      termsVersion: "2026-12",
      residencyDeclared: "CH",
      ts: "2026-11-01T09:00:00.000Z",
    });
    expect(d.allowance).toEqual({
      cap: 300_000_000_000n,
      remaining: 276_000_150_000n,
      seenAt: "2026-12-06T00:30:00.000Z",
      nextFee: { assessmentId: "x", fee: 23_999_850_000n, pdTo: 20764 },
    });
    const removed: HolderAlert = {
      id: "node-removed:0.0.10223690:20793",
      accountId: A,
      kind: "node-removed",
      severity: "critical",
      period: 20793,
      title: "Your node left the network",
      facts: {
        nodeId: 9,
        nodeAccountId: "0.0.12",
        lastSeenPeriod: 20792,
        stakeHbar: 2_000_000n,
        networkRate: 4_967n,
        dailyLoss: 9_934_000_000n,
        pendingRewardForfeited: 1_234_567_890_123n,
      },
    };
    expect(d.alerts).toEqual([{ id: "11", acknowledgedAt: null, alert: removed }]);
  });

  it("reads every kind of alert with its facts back as bigint, and facts toWire left out as undefined", () => {
    const parsed = WIRE_ALERTS.map((a, i) => parseHolderAlert(a, `alerts[${i}]`));
    expect(parsed.map((a) => a.kind)).toEqual([
      "node-over-cap",
      "node-near-cap",
      "node-changed",
      "stale",
      "recovered",
    ]);
    expect(parsed[0]?.facts).toMatchObject({ stakeRewarded: 4_500_000_000_000_000n, rate: 3_000n });
    expect(parsed[0]?.facts).toHaveProperty("previousRate", undefined);
    expect(parsed[1]?.facts).toMatchObject({ fillBps: 9_777n, headroom: 100_000_000_000_000n });
    expect(parsed[2]?.facts).toEqual({
      nodeId: 5,
      events: [{ nodeId: 5, period: 20791, kind: "updated", fields: ["description"] }],
    });
    expect(parsed[3]?.facts).toMatchObject({ threshold: 330, pendingReward: 98_765_432_100n });
    expect(parsed[4]?.facts).toMatchObject({ nearCap: true, rate: 4_967n });
    const w = wire();
    const facts = (w["alerts"] as { alert: { facts: Record<string, unknown> } }[])[0]?.alert.facts ?? {};
    delete facts["nodeAccountId"];
    delete facts["lastSeenPeriod"];
    const alert = parseDashboard(w).alerts[0]?.alert;
    expect(alert?.kind === "node-removed" && alert.facts.nodeAccountId).toBeUndefined();
    expect(alert?.kind === "node-removed" && alert.facts.lastSeenPeriod).toBeUndefined();
  });

  it("reads an acknowledged alert", () => {
    const w = wire();
    (w["alerts"] as Record<string, unknown>[])[0] = {
      ...(w["alerts"] as Record<string, unknown>[])[0],
      acknowledgedAt: "2026-12-06T12:00:00.000Z",
    };
    expect(parseDashboard(w).alerts[0]?.acknowledgedAt).toBe("2026-12-06T12:00:00.000Z");
  });

  it("keeps amounts above 2^53 exact", () => {
    const w = wire();
    (w["fees"] as Record<string, unknown>)["assessed"] = "9791158348215106";
    expect(parseDashboard(w).fees.assessed).toBe(9_791_158_348_215_106n);
  });

  it("reads a holder with no client row: no consent, proposal, allowance or alerts", () => {
    const w = wire();
    w["tier"] = null;
    w["status"] = null;
    w["consent"] = null;
    w["proposal"] = null;
    w["executions"] = [];
    w["fees"] = { assessed: "0", collected: "0", unpaid: "0", assessments: [] };
    w["allowance"] = null;
    w["alerts"] = [];
    expect(parseDashboard(w)).toMatchObject({
      tier: null,
      status: null,
      consent: null,
      proposal: null,
      executions: [],
      allowance: null,
      alerts: [],
    });
  });

  it("reads an allowance never read by the watcher", () => {
    const w = wire();
    w["allowance"] = { cap: null, remaining: null, seenAt: null, nextFee: null };
    expect(parseDashboard(w).allowance).toEqual({ cap: null, remaining: null, seenAt: null, nextFee: null });
  });

  it("refuses floats, numbers for amounts, and unknown enum values, naming the field", () => {
    const cases: [(w: Record<string, unknown>) => void, string][] = [
      [(w) => ((w["fees"] as Record<string, unknown>)["assessed"] = "1.5"), "fees.assessed"],
      [(w) => ((w["fees"] as Record<string, unknown>)["collected"] = 5), "fees.collected"],
      [(w) => ((w["proposal"] as Record<string, unknown>)["stake"] = "1e8"), "proposal.stake"],
      [(w) => ((w["proposal"] as Record<string, unknown>)["state"] = "done"), "proposal.state"],
      [(w) => (w["tier"] = "gold"), "dashboard.tier"],
      [(w) => (w["executions"] = {}), "executions"],
      [(w) => (w["executions"] = [{ ...(w["executions"] as object[])[0], path: "x" }]), "executions[0].path"],
      [(w) => (w["period"] = 20793.5), "dashboard.period"],
      [(w) => delete w["alerts"], "alerts"],
      [(w) => delete w["consent"], "consent"],
      [(w) => ((w["allowance"] as Record<string, unknown>)["remaining"] = 5), "allowance.remaining"],
      [(w) => ((w["allowance"] as Record<string, unknown>)["seenAt"] = 0), "allowance.seenAt"],
      [(w) => (alertOf(w)["id"] = 11), "alerts[0].id"],
      [(w) => (alertOf(w)["alert"] = { ...alertBody(w), kind: "node-exploded" }), "alerts[0].alert.kind"],
      [(w) => (alertOf(w)["alert"] = { ...alertBody(w), severity: "panic" }), "alerts[0].alert.severity"],
      [(w) => (alertFactsOf(w)["dailyLoss"] = 9934000000), "alerts[0].alert.facts.dailyLoss"],
      [
        (w) => (alertFactsOf(w)["pendingRewardForfeited"] = "1.5"),
        "alerts[0].alert.facts.pendingRewardForfeited",
      ],
      [(w) => (alertFactsOf(w)["nodeAccountId"] = 12), "alerts[0].alert.facts.nodeAccountId"],
    ];
    for (const [mutate, path] of cases) {
      const w = wire();
      mutate(w);
      expect(() => parseDashboard(w), path).toThrow(DashboardParseError);
      try {
        parseDashboard(w);
      } catch (e) {
        expect(e instanceof DashboardParseError ? e.path : "", path).toBe(path);
      }
    }
    expect(() => parseDashboard(null)).toThrow(DashboardParseError);
  });
});

const alertOf = (w: Record<string, unknown>) => (w["alerts"] as Record<string, unknown>[])[0] ?? {};
const alertBody = (w: Record<string, unknown>) => alertOf(w)["alert"] as Record<string, unknown>;
const alertFactsOf = (w: Record<string, unknown>) => alertBody(w)["facts"] as Record<string, unknown>;

describe("alerts for display", () => {
  const records = (): DashboardAlert[] => [
    ...WIRE_ALERTS.map((a, i) => ({
      id: String(20 + i),
      acknowledgedAt: null,
      alert: parseHolderAlert(a, "a"),
    })),
    ...parseDashboard(wire()).alerts,
  ];

  it("sorts newest day first and most severe first within a day", () => {
    expect(sortAlerts(records()).map((r) => [r.alert.period, r.alert.severity])).toEqual([
      [20793, "critical"],
      [20792, "info"],
      [20791, "warning"],
      [20791, "info"],
      [20790, "warning"],
      [20790, "watch"],
    ]);
  });

  it("marks critical and warning alerts urgent", () => {
    expect((["critical", "warning", "watch", "info"] as const).map(isUrgent)).toEqual([
      true,
      true,
      false,
      false,
    ]);
  });

  it("formats the key facts from the exact amounts", () => {
    const byKind = new Map(records().map((r) => [r.alert.kind, alertFacts(r.alert)]));
    expect(byKind.get("node-removed")).toEqual([
      { label: "Node", value: "node 9 (0.0.12)" },
      { label: "Last seen", value: "2026-12-05" },
      { label: "Your stake", value: "2,000,000 HBAR" },
      { label: "Reward lost per day", value: "99.34000000 HBAR" },
      { label: "Pending reward forfeited", value: "12345.67890123 HBAR" },
    ]);
    expect(byKind.get("node-over-cap")).toEqual([
      { label: "Node", value: "node 5 (0.0.8)" },
      { label: "Node rate", value: "1.09% a year (network 1.81%)" },
      { label: "Stake on the node", value: "45,000,000 HBAR of a 45,000,000 HBAR cap" },
      { label: "Reward lost per day", value: "39.34000000 HBAR" },
    ]);
    expect(byKind.get("node-near-cap")).toEqual([
      { label: "Node", value: "node 5 (0.0.8)" },
      { label: "Filled", value: "97.77% of its cap" },
      { label: "Room left", value: "1,000,000 HBAR" },
    ]);
    expect(byKind.get("node-changed")).toEqual([
      { label: "Node", value: "node 5" },
      { label: "2026-12-04", value: "updated: description" },
    ]);
    expect(byKind.get("stale")).toEqual([
      { label: "Node", value: "node 5" },
      { label: "Days without a reward payout", value: "330" },
      { label: "Reward starts to be forfeited", value: "2027-01-08 (in 35 days)" },
      { label: "Pending reward", value: "987.65432100 HBAR" },
    ]);
    expect(byKind.get("recovered")).toEqual([
      { label: "Node", value: "node 5 (0.0.8)" },
      { label: "Node rate", value: "1.81% a year (network 1.81%)" },
      { label: "Room under the cap", value: "still nearly full" },
    ]);
  });

  it("leaves out facts the engine did not have", () => {
    const w = wire();
    delete alertFactsOf(w)["nodeAccountId"];
    delete alertFactsOf(w)["lastSeenPeriod"];
    const a = parseDashboard(w).alerts[0];
    expect(a && alertFacts(a.alert).map((f) => f.label)).toEqual([
      "Node",
      "Your stake",
      "Reward lost per day",
      "Pending reward forfeited",
    ]);
    expect(a && alertFacts(a.alert)[0]).toEqual({ label: "Node", value: "node 9" });
  });
});

describe("sign-in bodies", () => {
  it("reads the challenge and the session", () => {
    expect(
      parseChallenge({
        challengeId: "c1",
        accountId: A,
        message: "restaker.app wants you to sign in",
        nonce: "n",
        issuedAt: "2026-12-06T12:00:00.000Z",
        expiresAt: "2026-12-06T12:05:00.000Z",
      }),
    ).toEqual({
      challengeId: "c1",
      accountId: A,
      message: "restaker.app wants you to sign in",
      expiresAt: "2026-12-06T12:05:00.000Z",
    });
    expect(parseSession({ token: "v1.a.b", accountId: A, issuedAt: "x", expiresAt: "y" })).toEqual({
      token: "v1.a.b",
      accountId: A,
      expiresAt: "y",
    });
    expect(() => parseSession({ accountId: A })).toThrow(DashboardParseError);
  });
});

/** A fetch that answers from a table and records what was asked. */
function fakeFetch(answers: Record<string, { status: number; body: unknown }>) {
  const calls: { url: string; init: RequestInit | undefined }[] = [];
  const fn: Fetch = async (url, init) => {
    calls.push({ url, init });
    const a = answers[`${init?.method ?? "GET"} ${url}`];
    if (!a) throw new TypeError("network down");
    return new Response(JSON.stringify(a.body), { status: a.status });
  };
  return { fn, calls };
}

describe("API calls", () => {
  it("sends the token as a Bearer header through the /api rewrite, without caching", async () => {
    const f = fakeFetch({ "GET /api/v1/me/dashboard": { status: 200, body: wire() } });
    const res = await fetchDashboard("v1.tok.sig", f.fn);
    expect(res.ok && res.data.accountId).toBe(A);
    expect(f.calls).toHaveLength(1);
    expect(f.calls[0]?.init).toMatchObject({
      method: "GET",
      cache: "no-store",
      headers: { authorization: "Bearer v1.tok.sig" },
    });
  });

  it("turns 401, 503, unreachable and malformed answers into messages", async () => {
    const unauth = fakeFetch({
      "GET /api/v1/me/dashboard": { status: 401, body: { error: "token_expired" } },
    });
    expect(await fetchDashboard("t", unauth.fn)).toEqual({
      ok: false,
      status: 401,
      message: "Your session has ended. Sign in again.",
    });
    const down = fakeFetch({
      "GET /api/v1/me/dashboard": { status: 503, body: { error: "state_unavailable" } },
    });
    expect(await fetchDashboard("t", down.fn)).toMatchObject({ ok: false, status: 503 });
    expect(await fetchDashboard("t", fakeFetch({}).fn)).toMatchObject({ ok: false, status: 0 });
    const bad = fakeFetch({ "GET /api/v1/me/dashboard": { status: 200, body: { accountId: A } } });
    const r = await fetchDashboard("t", bad.fn);
    expect(r.ok).toBe(false);
    expect(r.ok ? "" : r.message).toMatch(/^Unexpected answer from the API/);
  });

  it("acknowledges an alert by POST with the token, and reports 404 and 401", async () => {
    const f = fakeFetch({
      "POST /api/v1/me/alerts/11/ack": { status: 200, body: { status: "acknowledged" } },
      "POST /api/v1/me/alerts/12/ack": {
        status: 404,
        body: { error: "not_found", message: "no such alert" },
      },
    });
    expect(await acknowledgeAlert("v1.tok.sig", "11", f.fn)).toEqual({
      ok: true,
      data: { status: "acknowledged" },
    });
    expect(f.calls[0]?.init).toMatchObject({
      method: "POST",
      cache: "no-store",
      headers: { authorization: "Bearer v1.tok.sig" },
    });
    expect(f.calls[0]?.init?.body).toBeUndefined();
    expect(await acknowledgeAlert("t", "12", f.fn)).toEqual({
      ok: false,
      status: 404,
      message: "no such alert",
    });
    const unauth = fakeFetch({
      "POST /api/v1/me/alerts/11/ack": { status: 401, body: { error: "token_expired" } },
    });
    expect(await acknowledgeAlert("t", "11", unauth.fn)).toMatchObject({
      ok: false,
      status: 401,
      message: "Your session has ended. Sign in again.",
    });
    const odd = fakeFetch({ "POST /api/v1/me/alerts/11/ack": { status: 200, body: { status: "done" } } });
    expect((await acknowledgeAlert("t", "11", odd.fn)).ok).toBe(false);
  });

  it("asks for a challenge and passes the API's refusal through", async () => {
    const f = fakeFetch({
      "POST /api/v1/auth/challenge": { status: 400, body: { error: "invalid_request", issues: ["x"] } },
    });
    expect(await requestChallenge("0.0.abc", f.fn)).toEqual({
      ok: false,
      status: 400,
      message: "invalid_request",
    });
    expect(f.calls[0]?.init?.body).toBe(JSON.stringify({ accountId: "0.0.abc" }));
  });

  it("signs in: challenge, wallet signature over the exact text, verify", async () => {
    const f = fakeFetch({
      "POST /api/v1/auth/challenge": {
        status: 200,
        body: { challengeId: "c1", accountId: A, message: "sign me", expiresAt: "z" },
      },
      "POST /api/v1/auth/verify": { status: 200, body: { token: "v1.t.s", accountId: A, expiresAt: "z" } },
    });
    const c = await requestChallenge(A, f.fn);
    expect(c.ok).toBe(true);
    if (!c.ok) return;
    const signed: [string, string][] = [];
    const res = await completeSignIn(
      c.data,
      async (acc, msg) => {
        signed.push([acc, msg]);
        return "c2lnbWFw";
      },
      f.fn,
    );
    expect(res).toEqual({ ok: true, data: { token: "v1.t.s", accountId: A, expiresAt: "z" } });
    expect(signed).toEqual([[A, "sign me"]]);
    expect(JSON.parse(String(f.calls[1]?.init?.body))).toEqual({
      challengeId: "c1",
      signature: "c2lnbWFw",
      message: "sign me",
    });
  });

  it("stops when the wallet refuses, and refuses a session for another account", async () => {
    const f = fakeFetch({
      "POST /api/v1/auth/verify": { status: 200, body: { token: "t", accountId: "0.0.2", expiresAt: "z" } },
    });
    const challenge = { challengeId: "c1", accountId: A, message: "m", expiresAt: "z" };
    const refused = await completeSignIn(
      challenge,
      async () => {
        throw new Error("user rejected");
      },
      f.fn,
    );
    expect(refused).toMatchObject({ ok: false, message: expect.stringContaining("user rejected") });
    expect(f.calls).toHaveLength(0);
    const other = await completeSignIn(challenge, async () => "sig", f.fn);
    expect(other).toMatchObject({ ok: false, message: "Signed in as 0.0.2, not 0.0.10223690." });
  });
});
