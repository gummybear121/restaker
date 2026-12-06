import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { PrivateKey } from "@hiero-ledger/sdk";
import { decodeLedgerMessage, parseMirrorJson } from "@restaker/core";
import { FakeE2ETestnet, type FakeE2EOptions } from "./e2e/fake-e2e-testnet.ts";
import { E2EStateSchema } from "./e2e/state.ts";
import { derivedKey } from "./testnet-staking/env.ts";
import { main, type E2EDeps } from "./e2e-testnet.ts";

/** Evidence JSON is walked freely in assertions; its shape is checked by the expectations themselves. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Evidence = Record<string, any>;

const FUNDER = "0.0.5005";
const key = PrivateKey.fromBytesED25519(new Uint8Array(32).fill(7));
const ENV = { TESTNET_FUNDER_ID: FUNDER, TESTNET_FUNDER_KEY: key.toStringDer() };
const RUN = "20261208";

function harness(opts: Partial<FakeE2EOptions> = {}, env: NodeJS.ProcessEnv = ENV) {
  const net = new FakeE2ETestnet({
    funder: FUNDER,
    funderKey: key.publicKey,
    now: new Date("2026-12-08T10:00:00Z"),
    ...opts,
  });
  const dir = mkdtempSync(join(tmpdir(), "e2e-"));
  const out: string[] = [];
  const err: string[] = [];
  const deps: E2EDeps = {
    env,
    now: () => net.now,
    mirror: () => net.mirror(),
    chain: () => net.chain(),
    stdout: (l) => out.push(l),
    stderr: (l) => err.push(l),
    sleep: async (ms) => void (net.now = new Date(net.now.getTime() + ms)),
    home: dir,
    mirrorWaitMs: 15_000,
  };
  const state = join(dir, ".restaker", "verification", `e2e-testnet-${RUN}.json`);
  const run = (...args: string[]) => main(args, deps);
  const evidence = (file: string) => parseMirrorJson(readFileSync(join(dir, file), "utf8")) as Evidence;
  const loadState = () => E2EStateSchema.parse(JSON.parse(readFileSync(state, "utf8")));
  return { net, dir, out, err, run, state, evidence, deps, loadState };
}

describe("testnet end-to-end harness", () => {
  it("runs every step once on the fake testnet and passes; a re-run sends nothing", async () => {
    const h = harness();
    expect(await h.run("--execute", "--out", join(h.dir, "e2e.json"))).toBe(0);
    const ev = h.evidence("e2e.json");
    expect(ev["verdict"]).toBe("PASS");
    expect(ev["steps"].map((s: Evidence) => [s["step"], s["status"]])).toEqual([
      ["setup", "pass"],
      ["propose", "pass"],
      ["move", "pass"],
      ["reconcile", "pass"],
      ["trigger", "pass"],
      ["allowance", "pass"],
      ["assess", "pass"],
      ["pull", "pass"],
      ["topic", "pass"],
      ["hcs", "pass"],
    ]);
    expect(ev["notReached"]).toEqual([]);
    const st = h.loadState();
    const holder = st.holder ?? "";
    expect(ev["holder"]).toBe(holder);

    // Exactly one of each transaction, in order, with the product's memos and payers.
    expect(h.net.sent.map((t) => [t.name, t.payer, t.memo])).toEqual([
      ["CRYPTOCREATEACCOUNT", FUNDER, `restaker:e2e:${RUN}`],
      // The per-proposal memo (task C1), which the reconciler matches to the proposal.
      ["CRYPTOUPDATEACCOUNT", holder, `restaker:move:e2e-${RUN}`],
      ["CRYPTOTRANSFER", FUNDER, "restaker:payout:v1"],
      ["CRYPTOAPPROVEALLOWANCE", holder, `restaker:e2e:${RUN}`],
      ["CRYPTOTRANSFER", FUNDER, `restaker:fee:fee_assessed:${holder}:2026-12`],
      ["CONSENSUSCREATETOPIC", FUNDER, ""],
      ...Array.from({ length: 5 }, () => ["CONSENSUSSUBMITMESSAGE", FUNDER, ""]),
    ]);

    // Propose: wf-v1 proposes nothing on testnet data (every node is over max_stake): a direct row.
    expect(st.proposal).toMatchObject({ id: `e2e-${RUN}`, fromNode: 0, toNode: 1, source: "direct" });
    expect(st.proposal?.allocator).toMatch(/^no proposal/);
    expect(h.net.account(holder).node).toBe(1);
    expect(st.reconcile).toMatchObject({ state: "executed", path: "direct", passed: true });
    expect(st.reconcile?.tx).toBe(st.steps["move"]?.txId);

    // Assess and pull: the nominal 15 tinybar left the holder through the allowance.
    expect(st.assessment).toMatchObject({ fee: "15", extra: "100", rateOld: "458", rateNew: "468" });
    expect(st.pull).toMatchObject({ state: "confirmed", amount: "15", passed: true });
    expect(h.net.allowances.get(`${holder}>${FUNDER}`)).toMatchObject({
      granted: 100_000_000n,
      remaining: 99_999_985n,
    });

    // HCS: five messages on the run's topic, stored byte for byte, move_executed as the reconciler built it.
    const topic = h.net.topics.get(st.topic ?? "");
    expect(topic).toMatchObject({ memo: `restaker:e2e:${RUN}`, adminKey: null, seq: 5 });
    const stored = [...h.net.messages.values()].map((m) =>
      Buffer.from((JSON.parse(m) as { message: string }).message, "base64").toString("utf8"),
    );
    expect(stored).toEqual(
      ["move_executed", "payout_trigger", "allowance", "fee_assessed", "fee_collected"].map(
        (t) => st.ledger[t]?.payload,
      ),
    );
    expect(st.ledger["move_executed"]?.payload).toBe(st.reconcile?.ledger?.payload);
    const types = stored.map((m) => decodeLedgerMessage(m));
    expect(types.map((m) => m.t)).toEqual([
      "move_executed",
      "payout_trigger",
      "allowance",
      "fee_assessed",
      "fee_collected",
    ]);
    expect(types[4]).toMatchObject({
      fee: "15",
      asm: `fee_assessed:${holder}:2026-12`,
      tx: st.steps["pull"]?.txId,
    });

    // Evidence: every transaction with its mirror URL.
    const txs = ev["steps"].flatMap((s: Evidence) => s["txs"]);
    // (reconcile cites the move it confirmed, so the move appears twice.)
    expect(new Set(txs.map((t: Evidence) => t["transactionId"])).size).toBe(11);
    for (const t of txs)
      expect(t.mirrorUrl).toMatch(/^https:\/\/testnet\.mirrornode\.hedera\.com\/api\/v1\/transactions\//);

    // No private key anywhere on disk: neither the funder's nor the derived holder key.
    const holderKey = derivedKey(key, `restaker:e2e:holder:${RUN}`);
    expect(st.holderPublicKey).toBe(holderKey.publicKey.toStringDer());
    for (const file of [h.state, join(h.dir, "e2e.json")]) {
      const text = readFileSync(file, "utf8");
      for (const secret of [
        key.toStringDer(),
        key.toStringRaw(),
        holderKey.toStringDer(),
        holderKey.toStringRaw(),
      ])
        expect(text).not.toContain(secret);
    }

    // Re-run: nothing is sent again, the verdict stands.
    expect(await h.run("--execute")).toBe(0);
    expect(h.net.sent).toHaveLength(11);
    expect(h.out.at(-1)).toBe("verdict: PASS");
  });

  it("resumes after a crash between send and record, and after mirror lag, without sending twice", async () => {
    const h = harness();
    h.net.dropResponse = (t) => t.memo === "restaker:payout:v1";
    expect(await h.run("--execute")).toBe(2);
    expect(h.err.join("\n")).toContain("socket hang up");
    expect(h.loadState().steps["trigger"]?.status).toBe("pending");

    // The mirror lags: the pending trigger is still in its valid window, so the run says when to retry.
    h.net.mirrorLagging = true;
    expect(await h.run("--execute")).toBe(75);
    expect(h.net.sentWithMemo("restaker:payout:v1")).toHaveLength(1);

    h.net.mirrorLagging = false;
    expect(await h.run("--execute", "--out", join(h.dir, "e.json"))).toBe(0);
    expect(h.evidence("e.json")["verdict"]).toBe("PASS");
    expect(h.net.sentWithMemo("restaker:payout:v1")).toHaveLength(1);
    expect(h.net.sent).toHaveLength(11);
  });

  it("re-derives the holder key in a new process and refuses a different funder key", async () => {
    const h = harness();
    h.net.dropResponse = (t) => t.name === "CRYPTOAPPROVEALLOWANCE";
    expect(await h.run("--execute")).toBe(2);
    // The approval signed by the re-derived key reaches the mirror; the run finishes.
    expect(await h.run("--execute")).toBe(0);
    expect(h.net.sent.filter((t) => t.name === "CRYPTOAPPROVEALLOWANCE")).toHaveLength(1);

    const other = PrivateKey.fromBytesED25519(new Uint8Array(32).fill(9));
    const st = h.loadState();
    writeFileSync(h.state, JSON.stringify({ ...st, completedAt: undefined }));
    const wrong = { ...h.deps, env: { TESTNET_FUNDER_ID: FUNDER, TESTNET_FUNDER_KEY: other.toStringDer() } };
    expect(await main(["--execute", "--run-id", RUN], wrong)).toBe(65);
    expect(h.err.join("\n")).toContain("derived holder key does not match");
  });

  it("fails at reconcile when the mirror does not show our memo, and sends nothing after", async () => {
    const h = harness({ updateMemoOnMirror: "" });
    expect(await h.run("--execute", "--out", join(h.dir, "e.json"))).toBe(1);
    const ev = h.evidence("e.json");
    expect(ev["verdict"]).toBe("FAIL");
    expect(ev["failure"].step).toBe("reconcile");
    expect(ev["failure"].reason).toContain("path manual");
    expect(ev["notReached"]).toEqual(["trigger", "allowance", "assess", "pull", "topic", "hcs"]);
    expect(h.net.sent.map((t) => t.name)).toEqual(["CRYPTOCREATEACCOUNT", "CRYPTOUPDATEACCOUNT"]);
    // The failure is final: a re-run reports it and sends nothing.
    expect(await h.run("--execute")).toBe(1);
    expect(h.net.sent).toHaveLength(2);
    expect(h.out.join("\n")).toContain("already failed at reconcile");
  });

  it("fails when the network refuses the pull, and publishes nothing", async () => {
    const h = harness({
      fail: (t) => (t.memo.startsWith("restaker:fee:") ? "AMOUNT_EXCEEDS_ALLOWANCE" : undefined),
    });
    expect(await h.run("--execute", "--out", join(h.dir, "e.json"))).toBe(1);
    const ev = h.evidence("e.json");
    expect(ev["failure"]).toEqual({ step: "pull", reason: "pull ended AMOUNT_EXCEEDS_ALLOWANCE" });
    expect(ev["steps"].at(-1).txs[0].status).toBe("AMOUNT_EXCEEDS_ALLOWANCE");
    expect(h.net.sent.some((t) => t.name.startsWith("CONSENSUS"))).toBe(false);
    expect(await h.run("--execute")).toBe(1);
    expect(h.net.sentWithMemo("restaker:fee:")).toHaveLength(1);
  });

  it("refuses the pull before sending when the spend limit (allowance) is below the fee", async () => {
    const h = harness();
    expect(await h.run("--execute", "--allowance-tinybar", "5", "--out", join(h.dir, "e.json"))).toBe(1);
    const ev = h.evidence("e.json");
    expect(ev["failure"].step).toBe("pull");
    expect(ev["failure"].reason).toContain("remaining-allowance");
    expect(h.net.sentWithMemo("restaker:fee:")).toHaveLength(0);
  });

  it("dry run without the funder key builds every transaction, sends nothing and writes no state", async () => {
    const h = harness({}, { TESTNET_FUNDER_ID: FUNDER });
    expect(await h.run("--out", join(h.dir, "dry.json"))).toBe(0);
    expect(h.net.sent).toHaveLength(0);
    expect(existsSync(h.state)).toBe(false);
    expect(h.out.join("\n")).toContain("DRY RUN");
    expect(h.out.filter((l) => l.startsWith("[dry run]") && l.includes("would send"))).toHaveLength(11);
    const ev = h.evidence("dry.json");
    expect(ev["verdict"]).toBe("DRY RUN");
    expect(ev["steps"].every((s: Evidence) => s["status"] === "dry-run")).toBe(true);
    // Only GETs against the mirror.
    expect(h.net.requests.every((p) => p.startsWith("/api/v1/"))).toBe(true);
  });

  it("refuses to propose or sign after the 23:45 UTC signing close", async () => {
    const h = harness({ now: new Date("2026-12-08T23:50:00Z") });
    expect(await h.run("--execute")).toBe(75);
    expect(h.err.join("\n")).toContain("2026-12-09T00:05:00.000Z");
    expect(h.net.sent.map((t) => t.name)).toEqual(["CRYPTOCREATEACCOUNT"]);
  });

  it("refuses bad usage, missing env and another funder's state", async () => {
    const h = harness();
    expect(await h.run("--bogus")).toBe(64);
    expect(await h.run("--help")).toBe(0);
    expect(await h.run("--run-id", "no spaces")).toBe(64);
    expect(await h.run("--holder-hbar", "1")).toBe(64);
    expect(await h.run("--topic", "topic")).toBe(64);
    expect(await harness({}, {}).run()).toBe(64);
    expect(await harness({}, { TESTNET_FUNDER_ID: FUNDER }).run("--execute")).toBe(64);
    expect(await harness({}, { ...ENV, TESTNET_FUNDER_KEY: "not-a-key" }).run("--execute")).toBe(64);
    await h.run("--execute");
    const other = harness({}, { ...ENV, TESTNET_FUNDER_ID: "0.0.6006" });
    expect(await main(["--state", h.state], other.deps)).toBe(65);
  });

  it("writes to a given topic instead of creating one", async () => {
    const h = harness();
    // An existing topic whose submit key is the funder's, made by an earlier run.
    expect(await h.run("--execute", "--run-id", "first")).toBe(0);
    const topic = E2EStateSchema.parse(
      JSON.parse(readFileSync(join(h.dir, ".restaker", "verification", "e2e-testnet-first.json"), "utf8")),
    ).topic;
    expect(await h.run("--execute", "--run-id", "second", "--topic", topic ?? "")).toBe(0);
    expect(h.net.sent.filter((t) => t.name === "CONSENSUSCREATETOPIC")).toHaveLength(1);
    expect(h.net.topics.get(topic ?? "")?.seq).toBe(10);
  });
});
