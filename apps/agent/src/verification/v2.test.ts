import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { PrivateKey } from "@hiero-ledger/sdk";
import { parseMirrorJson } from "@restaker/core";
import type { CliDeps } from "./testnet-staking/cli.ts";
import { derivedKey } from "./testnet-staking/env.ts";
import { FakeTestnet } from "./testnet-staking/fake-testnet.ts";
import { SECOND_KEY_LABEL, tinybarToUsd } from "./testnet-staking/v2-stages.ts";
import { main } from "./v2.ts";

/** Evidence JSON is walked freely in assertions; its shape is checked by the expectations themselves. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Evidence = Record<string, any>;

const FUNDER = "0.0.5005";
const key = PrivateKey.fromBytesED25519(new Uint8Array(32).fill(2));
const second = derivedKey(key, SECOND_KEY_LABEL);

function harness(
  env: NodeJS.ProcessEnv = { TESTNET_FUNDER_ID: FUNDER, TESTNET_FUNDER_KEY: key.toStringDer() },
) {
  const net = new FakeTestnet({ funder: FUNDER, now: new Date("2026-12-08T10:00:00Z") });
  const dir = mkdtempSync(join(tmpdir(), "v2-"));
  const out: string[] = [];
  const deps: CliDeps = {
    env,
    now: () => net.now,
    mirror: () => net.mirror(),
    chain: () => net.chain(),
    stdout: (l) => out.push(l),
    stderr: (l) => out.push(l),
    sleep: async (ms) => void (net.now = new Date(net.now.getTime() + ms)),
    home: dir,
  };
  const run = (...args: string[]) => main([...args, "--state", join(dir, "v2.json")], deps);
  const evidence = (f: string) => parseMirrorJson(readFileSync(join(dir, f), "utf8")) as Evidence;
  return { net, dir, out, run, evidence };
}

describe("V2(b) stages", () => {
  it("creates a 1-key and a 2-of-2 account, sends the same CryptoUpdate to each and records both fees", async () => {
    const h = harness();
    expect(await h.run("run", "--execute", "--out", join(h.dir, "run.json"))).toBe(0);
    const [single, multi, upd1, upd2] = h.net.sent;
    expect(single?.create?.key).toBe(key.publicKey.toStringDer());
    expect(multi?.create?.key).toBe(
      `threshold 2 of [${key.publicKey.toStringDer()}, ${second.publicKey.toStringDer()}]`,
    );
    expect(upd1).toMatchObject({
      kind: "CryptoUpdateAccount",
      payer: FUNDER,
      signers: [key.publicKey.toStringDer()],
    });
    expect(upd2?.signers).toEqual([key.publicKey.toStringDer(), second.publicKey.toStringDer()].sort());
    expect(upd1?.update?.accountMemo).toBe(upd2?.update?.accountMemo);

    const e = h.evidence("run.json");
    expect(e["passed"]).toBe(true);
    // The simulator charges 400,000 + 50,000 per signature.
    expect(e["evidence"].fees).toMatchObject({
      singleSignature: 450_000n,
      twoSignatures: 500_000n,
      extraSignature: 50_000n,
      usd: { extraSignature: "0.00002443" },
    });

    // Re-running sends nothing; evaluate reads the same answer from the state file.
    expect(await h.run("run", "--execute")).toBe(0);
    expect(h.net.sent).toHaveLength(4);
    expect(await h.run("evaluate", "--out", join(h.dir, "eval.json"))).toBe(0);
    expect(h.evidence("eval.json")["evidence"].fees.extraSignature).toBe(50_000n);
  });

  it("dry run with the key shows 1 and 2 signatures and sends nothing", async () => {
    const h = harness();
    expect(await h.run("run")).toBe(0);
    expect(h.net.sent).toHaveLength(0);
    expect(h.out.join("\n")).toMatch(/update:single: 1 signature\(s\)/);
    expect(h.out.join("\n")).toMatch(/update:multi: 2 signature\(s\)/);
  });

  it("evaluate before run is a missing precondition", async () => {
    expect(await harness().run("evaluate")).toBe(65);
  });
});

describe("tinybarToUsd", () => {
  it("converts at the mirror's cent/HBAR rate, rounding down to 1e-8 USD", () => {
    const rate = { cent_equivalent: 146_585n, hbar_equivalent: 30_000n, expiration_time: 0n };
    expect(tinybarToUsd(100_000_000n, rate)).toBe("0.04886166"); // 1 HBAR = 4.886166… cents
    expect(tinybarToUsd(450_249n, rate)).toBe("0.00021999"); // the real testnet CryptoUpdate fee
  });
});
