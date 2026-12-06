import { describe, expect, it } from "vitest";
import type { Fetch } from "./dashboard.ts";
import {
  DashboardParseError,
  fetchDashboard,
  parseChallenge,
  parseDashboard,
  parseSession,
  completeSignIn,
  requestChallenge,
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
    allowance: { cap: "300000000000", nextFee: { assessmentId: "x", fee: "23999850000", pdTo: 20764 } },
    alerts: [
      {
        id: "node-removed:0.0.10223690:20793",
        accountId: A,
        kind: "node-removed",
        severity: "critical",
        period: 20793,
        title: "Your node left the network",
        facts: { nodeId: 9, dailyLoss: "9934000000" },
      },
    ],
  };
}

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
    expect(d.allowance).toEqual({
      cap: 300_000_000_000n,
      nextFee: { assessmentId: "x", fee: 23_999_850_000n, pdTo: 20764 },
    });
    expect(d.alerts).toEqual([
      {
        id: "node-removed:0.0.10223690:20793",
        kind: "node-removed",
        severity: "critical",
        period: 20793,
        title: "Your node left the network",
      },
    ]);
  });

  it("keeps amounts above 2^53 exact", () => {
    const w = wire();
    (w["fees"] as Record<string, unknown>)["assessed"] = "9791158348215106";
    expect(parseDashboard(w).fees.assessed).toBe(9_791_158_348_215_106n);
  });

  it("reads a holder with no client row, no proposal, and no allowance or alert data", () => {
    const w = wire();
    w["tier"] = null;
    w["status"] = null;
    w["proposal"] = null;
    w["executions"] = [];
    w["fees"] = { assessed: "0", collected: "0", unpaid: "0", assessments: [] };
    delete w["allowance"];
    delete w["alerts"];
    const d = parseDashboard(w);
    expect(d).toMatchObject({ tier: null, status: null, proposal: null, executions: [] });
    expect(d).not.toHaveProperty("allowance");
    expect(d).not.toHaveProperty("alerts");
    w["allowance"] = null;
    expect(parseDashboard(w).allowance).toBeNull();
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
