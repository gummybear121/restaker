import { describe, expect, it } from "vitest";
import { retryAfterMs, runRamp, summarizeStep } from "./mirror-ramp.ts";

/** A virtual clock: sleep advances time, so the open-loop schedule runs instantly. */
function clock() {
  let t = 1_000_000;
  return { now: () => t, sleep: async (ms: number) => void (t += ms) };
}

const source = { name: "test", baseUrl: "https://mirror.invalid" };

describe("runRamp", () => {
  it("offers exactly rps × stepSeconds requests per step and records statuses", async () => {
    const c = clock();
    const r = await runRamp({
      source,
      path: "/api/v1/network/stake",
      steps: [2, 4],
      stepSeconds: 3,
      fetch: async () => new Response("{}", { status: 200 }),
      ...c,
    });
    expect(r.steps.map((s) => [s.rps, s.sent, s.statuses])).toEqual([
      [2, 6, { "200": 6 }],
      [4, 12, { "200": 12 }],
    ]);
    expect(r.first429).toBeNull();
    expect(r.url).toBe("https://mirror.invalid/api/v1/network/stake");
  });

  it("stops at the first 429, keeps Retry-After, and never ramps further", async () => {
    const c = clock();
    let n = 0;
    const r = await runRamp({
      source,
      path: "/api/v1/network/stake",
      steps: [1, 5, 10],
      stepSeconds: 2,
      fetch: async () =>
        ++n > 4 ? new Response("", { status: 429, headers: { "retry-after": "2" } }) : new Response("{}"),
      ...c,
    });
    expect(r.first429).toMatchObject({ rps: 5, retryAfter: "2" });
    expect(r.steps).toHaveLength(2);
    // Requests already in flight still complete, but the 10 RPS step never starts.
    expect(r.samples.every((s) => s.step <= 1)).toBe(true);
  });
});

describe("unique URLs", () => {
  it("replaces {i} with a running counter so no two requests share a URL", async () => {
    const urls: string[] = [];
    await runRamp({
      source,
      path: "/api/v1/accounts/0.0.{i}?transactions=false",
      firstIndex: 100,
      steps: [2],
      stepSeconds: 2,
      fetch: async (u) => (urls.push(String(u)), new Response("{}")),
      ...clock(),
    });
    expect(urls).toEqual(
      [100, 101, 102, 103].map((n) => `https://mirror.invalid/api/v1/accounts/0.0.${n}?transactions=false`),
    );
  });
});

describe("helpers", () => {
  it("reads Retry-After in seconds or as a date, defaulting to 1 s", () => {
    expect(retryAfterMs("3", 0)).toBe(3000);
    expect(retryAfterMs(null, 0)).toBe(1000);
    expect(retryAfterMs(new Date(5000).toUTCString(), 0)).toBe(5000);
  });

  it("summarises latency percentiles and achieved rate", () => {
    const s = summarizeStep(
      10,
      [10, 20, 30, 40].map((l) => ({
        step: 0,
        rps: 10,
        sentAtMs: 0,
        status: 200,
        latencyMs: l,
        retryAfter: null,
        rateLimitHeaders: {},
      })),
      400,
    );
    expect(s).toMatchObject({ sent: 4, p50Ms: 30, p95Ms: 40, achievedRps: 10 });
  });
});
