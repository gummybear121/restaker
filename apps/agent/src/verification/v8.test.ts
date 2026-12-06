import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { PrivateKey } from "@hiero-ledger/sdk";
import { parseMirrorJson } from "@restaker/core";
import type { CliDeps } from "./testnet-staking/cli.ts";
import { FakeTestnet, type FakeTestnetOptions } from "./testnet-staking/fake-testnet.ts";
import { V8StateSchema } from "./testnet-staking/v8-stages.ts";
import { main } from "./v8.ts";

/** Evidence JSON is walked freely in assertions; its shape is checked by the expectations themselves. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Evidence = Record<string, any>;

const FUNDER = "0.0.5005";
const key = PrivateKey.fromBytesED25519(new Uint8Array(32).fill(8));
const ENV = { TESTNET_FUNDER_ID: FUNDER, TESTNET_FUNDER_KEY: key.toStringDer() };

function harness(opts: Partial<FakeTestnetOptions> = {}) {
  const net = new FakeTestnet({ funder: FUNDER, now: new Date("2026-12-08T10:00:00Z"), ...opts });
  const dir = mkdtempSync(join(tmpdir(), "v8-"));
  const out: string[] = [];
  const err: string[] = [];
  const deps: CliDeps = {
    env: ENV,
    now: () => net.now,
    mirror: () => net.mirror(),
    chain: () => net.chain(),
    stdout: (l) => out.push(l),
    stderr: (l) => err.push(l),
    sleep: async (ms) => void (net.now = new Date(net.now.getTime() + ms)),
    home: dir,
  };
  const state = join(dir, "v8.json");
  const run = (...args: string[]) => main([...args, "--state", state], deps);
  const load = () => V8StateSchema.parse(JSON.parse(readFileSync(state, "utf8")));
  const evidence = (file: string) => parseMirrorJson(readFileSync(join(dir, file), "utf8")) as Evidence;
  return { net, dir, out, err, run, load, evidence };
}

/** setup on 2026-12-08 (s = 20795), move 2026-12-10 12:00 (D = 20797), triggers D+1 … D+3. */
async function fullRun(h: ReturnType<typeof harness>) {
  expect(await h.run("setup", "--execute")).toBe(0);
  h.net.at("2026-12-10T12:00:00Z");
  expect(await h.run("move", "--execute")).toBe(0);
  for (const day of ["2026-12-11", "2026-12-12", "2026-12-13"]) {
    h.net.at(`${day}T00:10:00Z`);
    expect(await h.run("trigger", "--execute")).toBe(0);
  }
}

describe("V8 stages", () => {
  it("enforces the calendar: 2 staked days, the 11:00–13:00 UTC window, one trigger per day", async () => {
    const h = harness();
    expect(await h.run("setup", "--execute", "--node-a", "0", "--node-b", "3", "--hbar", "100")).toBe(0);
    const st = h.load();
    expect(st).toMatchObject({ nodeA: 0, nodeB: 3, stakeTinybar: "10000000000", stakedPeriod: 20795 });
    // Z's key is the funder key, so the move can be signed later from env.
    expect(h.net.sent[0]?.create).toMatchObject({ key: key.publicKey.toStringDer(), stakedNodeId: 0 });

    expect(await h.run("trigger", "--execute")).toBe(65); // no move yet
    h.net.at("2026-12-09T12:00:00Z");
    expect(await h.run("move", "--execute")).toBe(75); // s + 1
    h.net.at("2026-12-10T10:30:00Z");
    expect(await h.run("move", "--execute")).toBe(75); // before 11:00
    expect(h.err.at(-1)).toContain("2026-12-10T11:00:00.000Z");
    h.net.at("2026-12-10T13:30:00Z");
    expect(await h.run("move", "--execute")).toBe(75); // after 13:00 → tomorrow 11:00
    expect(h.err.at(-1)).toContain("2026-12-11T11:00:00.000Z");
    expect(h.net.sent).toHaveLength(1);

    h.net.at("2026-12-10T12:00:00Z");
    expect(await h.run("move", "--execute")).toBe(0);
    expect(h.net.sent[1]).toMatchObject({
      kind: "CryptoUpdateAccount",
      payer: FUNDER,
      update: { account: st.account, stakedNodeId: 3, accountMemo: null },
      signers: [key.publicKey.toStringDer()],
    });
    expect(await h.run("move", "--execute")).toBe(0); // idempotent
    expect(h.net.sent).toHaveLength(2);
    expect(h.load().movePeriod).toBe(20797);

    h.net.at("2026-12-10T18:00:00Z");
    expect(await h.run("trigger", "--execute")).toBe(75); // still day D
    h.net.at("2026-12-11T00:10:00Z");
    expect(await h.run("trigger", "--execute")).toBe(0);
    expect(await h.run("trigger", "--execute")).toBe(75); // trigger-2 is due D+2
    expect(h.err.at(-1)).toContain("2026-12-12T00:05:00.000Z");
    expect(await h.run("evaluate")).toBe(65); // 1 of 3 triggers
    expect(h.net.sent.slice(2).map((s) => s.transfers)).toEqual([
      [
        { account: FUNDER, amount: "-1" },
        { account: st.account, amount: "1" },
      ],
    ]);
  });

  it("code-reading network: Σ = 0 + 100×455 + 100×455, verdict PASS", async () => {
    const h = harness();
    await fullRun(h);
    expect(await h.run("trigger", "--execute")).toBe(0); // all done, nothing sent
    expect(h.net.sent).toHaveLength(5);
    expect(await h.run("evaluate", "--out", join(h.dir, "eval.json"))).toBe(0);
    const ev = h.evidence("eval.json");
    expect(ev["passed"]).toBe(true);
    const e = ev["evidence"];
    expect(e.judgement).toMatchObject({ verdict: "code-reading", observedTotal: 91_000n });
    expect(e.prediction.code).toEqual({ perTrigger: [0n, 45_500n, 45_500n], total: 91_000n, missing: [] });
    expect(e.prediction.oldNodePaysSwitchDay.total).toBe(136_800n);
    expect(e.triggers.map((t: { period: bigint }) => t.period)).toEqual([20798n, 20799n, 20800n]);
    expect(e.checks).toMatchObject({
      stakePeriodStartIsMoveDay: true,
      movedToB: true,
      wholeHbarConstant: true,
      // The move itself paid period s + 1 = 20796 on node A: 100 × 458.
      movePayout: { observed: 45_800n, predicted: 45_800n, missingRates: [] },
    });
    expect(e.recommendation).toBe("keep forfeitDays = 1");
  });

  it("old-node-pays network: the first trigger also pays 100×458 for day D, verdict FAIL with the fallback", async () => {
    const h = harness({ oldNodePaysSwitchDay: true });
    await fullRun(h);
    expect(await h.run("evaluate", "--out", join(h.dir, "eval.json"))).toBe(1);
    const e = h.evidence("eval.json")["evidence"];
    expect(e.triggers.map((t: { paid: bigint }) => t.paid)).toEqual([45_800n, 45_500n, 45_500n]);
    expect(e.judgement).toMatchObject({
      verdict: "old-node-pays-switch-day",
      passed: false,
      perTriggerMatches: { oldNodePaysSwitchDay: true },
    });
    expect(e.recommendation).toContain("forfeitDays to 0");
  });

  it("dry-run move prints the CryptoUpdate and leaves the state untouched", async () => {
    const h = harness();
    await h.run("setup", "--execute");
    const before = readFileSync(join(h.dir, "v8.json"), "utf8");
    h.net.at("2026-12-10T12:00:00Z");
    expect(await h.run("move")).toBe(0);
    expect(h.out.join("\n")).toMatch(/\[dry run\] move: .*"stakedNodeId":3/);
    expect(readFileSync(join(h.dir, "v8.json"), "utf8")).toBe(before);
    expect(h.net.sent).toHaveLength(1);
  });

  it("refuses node A = node B", async () => {
    const h = harness();
    expect(await h.run("setup", "--node-a", "2", "--node-b", "2")).toBe(64);
  });
});
