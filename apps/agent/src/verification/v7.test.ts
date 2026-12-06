import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { PrivateKey } from "@hiero-ledger/sdk";
import { parseMirrorJson } from "@restaker/core";
import { FakeTestnet, type FakeTestnetOptions } from "./testnet-staking/fake-testnet.ts";
import type { CliDeps } from "./testnet-staking/cli.ts";
import { V7StateSchema } from "./testnet-staking/v7-stages.ts";
import { main } from "./v7.ts";

/** Evidence JSON is walked freely in assertions; its shape is checked by the expectations themselves. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Evidence = Record<string, any>;

const FUNDER = "0.0.5005";
const key = PrivateKey.fromBytesED25519(new Uint8Array(32).fill(5));
const ENV = { TESTNET_FUNDER_ID: FUNDER, TESTNET_FUNDER_KEY: key.toStringDer() };

function harness(opts: Partial<FakeTestnetOptions> = {}, env: NodeJS.ProcessEnv = ENV) {
  const net = new FakeTestnet({ funder: FUNDER, now: new Date("2026-12-08T10:00:00Z"), ...opts });
  const dir = mkdtempSync(join(tmpdir(), "v7-"));
  const out: string[] = [];
  const err: string[] = [];
  const deps: CliDeps = {
    env,
    now: () => net.now,
    mirror: () => net.mirror(),
    chain: () => net.chain(),
    stdout: (l) => out.push(l),
    stderr: (l) => err.push(l),
    sleep: async (ms) => void (net.now = new Date(net.now.getTime() + ms)),
    home: dir,
  };
  const state = join(dir, "v7.json");
  const run = (...args: string[]) => main([...args, "--state", state], deps);
  const evidence = (file: string) => parseMirrorJson(readFileSync(join(dir, file), "utf8")) as Evidence;
  return { net, dir, out, err, run, state, evidence, deps };
}

describe("V7 stages", () => {
  it("setup on day c, refuses to trigger before c+2 00:05 UTC, then passes with the 0-value pair", async () => {
    const h = harness();
    expect(await h.run("setup", "--execute", "--out", join(h.dir, "setup.json"))).toBe(0);
    const st = V7StateSchema.parse(JSON.parse(readFileSync(h.state, "utf8")));
    expect(st.stakedPeriod).toBe(20795);
    expect(Object.keys(st.accounts).sort()).toEqual(["pair", "single", "tinybar"]);
    expect(h.net.sent.map((s) => s.kind)).toEqual([
      "CryptoCreateAccount",
      "CryptoCreateAccount",
      "CryptoCreateAccount",
    ]);
    // X's key is never the funder's: nobody can sign for X.
    for (const s of h.net.sent) expect(s.create?.key).not.toBe(key.publicKey.toStringDer());
    expect(h.out.join("\n")).toContain("2026-12-10T00:05:00.000Z");

    // Re-running setup sends nothing.
    expect(await h.run("setup", "--execute")).toBe(0);
    expect(h.net.sent).toHaveLength(3);

    h.net.at("2026-12-09T23:00:00Z");
    expect(await h.run("trigger", "--execute")).toBe(75);
    h.net.at("2026-12-10T00:03:00Z");
    expect(await h.run("trigger", "--execute")).toBe(75);
    expect(h.err.join("\n")).toContain("2026-12-10T00:05:00.000Z");
    expect(h.net.sent).toHaveLength(3);

    h.net.at("2026-12-10T00:10:00Z");
    expect(await h.run("trigger", "--execute")).toBe(0);
    const triggers = h.net.sent.slice(3);
    const x = st.accounts;
    expect(triggers.map((t) => t.transfers)).toEqual([
      [
        { account: FUNDER, amount: "0" },
        { account: x.pair, amount: "0" },
      ],
      [{ account: x.single, amount: "0" }],
      [
        { account: FUNDER, amount: "-1" },
        { account: x.tinybar, amount: "1" },
      ],
    ]);
    for (const t of triggers) {
      expect(t.payer).toBe(FUNDER);
      expect(t.signers).toEqual([key.publicKey.toStringDer()]);
    }

    // Idempotent: a second trigger run the same day sends nothing.
    expect(await h.run("trigger", "--execute")).toBe(0);
    expect(h.net.sent).toHaveLength(6);

    expect(await h.run("evaluate", "--out", join(h.dir, "eval.json"))).toBe(0);
    const ev = h.evidence("eval.json");
    expect(ev["passed"]).toBe(true);
    expect(ev["evidence"].verdict).toEqual({
      passed: true,
      zeroValuePair: true,
      zeroValueSingle: true,
      oneTinybar: true,
      method: "zero-value-pair",
    });
    // 10 HBAR × 458 for period c+1, as the mirror's pending_reward and the engine both said.
    for (const c of ev["evidence"].cases) {
      expect(c).toMatchObject({
        status: "SUCCESS",
        paid: 4580n,
        pendingRewardBefore: 4580n,
        enginePrediction: 4580n,
      });
    }
    expect(ev["evidence"].records.pair.transactions[0].staking_reward_transfers).toEqual([
      { account: x.pair, amount: 4580n },
    ]);
  });

  it("when 0-value entries do not trigger, V7 fails and the keeper falls back to 1 tinybar", async () => {
    const h = harness({ zeroValueTriggers: false });
    await h.run("setup", "--execute");
    h.net.at("2026-12-10T06:00:00Z");
    expect(await h.run("trigger", "--execute")).toBe(0);
    expect(await h.run("evaluate", "--out", join(h.dir, "e.json"))).toBe(1);
    const ev = h.evidence("e.json")["evidence"];
    expect(ev.verdict).toMatchObject({
      passed: false,
      zeroValuePair: false,
      oneTinybar: true,
      method: "one-tinybar",
    });
    expect(ev.cases.map((c: { paid: bigint }) => c.paid)).toEqual([0n, 0n, 4580n]);
  });

  it("a [{X,0}] refused at precheck is recorded once and not retried", async () => {
    const h = harness({
      precheck: (s) => (s.memo === "restaker:v7:single" ? "INVALID_ACCOUNT_AMOUNTS" : undefined),
    });
    await h.run("setup", "--execute");
    h.net.at("2026-12-10T06:00:00Z");
    expect(await h.run("trigger", "--execute")).toBe(0);
    expect(await h.run("trigger", "--execute")).toBe(0);
    expect(h.net.sent.filter((s) => s.memo === "restaker:v7:single")).toHaveLength(1);
    expect(await h.run("evaluate", "--out", join(h.dir, "e.json"))).toBe(0);
    const single = h.evidence("e.json")["evidence"].cases[1];
    expect(single).toMatchObject({
      variant: "single",
      status: "INVALID_ACCOUNT_AMOUNTS",
      precheck: true,
      triggered: false,
    });
  });

  it("dry run needs no key, sends nothing and writes no state", async () => {
    const h = harness({}, { TESTNET_FUNDER_ID: FUNDER });
    expect(await h.run("setup")).toBe(0);
    expect(h.net.sent).toHaveLength(0);
    expect(existsSync(h.state)).toBe(false);
    expect(h.out.join("\n")).toContain("DRY RUN");
    expect(h.out.filter((l) => l.includes("would send CryptoCreateAccount"))).toHaveLength(3);
  });

  it("refuses bad usage, missing env, missing state and another funder's state", async () => {
    const h = harness();
    expect(await h.run("bogus")).toBe(64);
    expect(await main(["--help"], h.deps)).toBe(0);
    expect(await harness({}, {}).run("setup")).toBe(64);
    expect(await harness({}, { TESTNET_FUNDER_ID: FUNDER }).run("setup", "--execute")).toBe(64);
    expect(await h.run("trigger", "--execute")).toBe(65);
    expect(await h.run("evaluate")).toBe(65);
    await h.run("setup", "--execute");
    expect(await h.run("evaluate")).toBe(65);
    const other = harness({}, { ...ENV, TESTNET_FUNDER_ID: "0.0.6006" });
    expect(await main(["evaluate", "--state", h.state], other.deps)).toBe(65);
  });
});
