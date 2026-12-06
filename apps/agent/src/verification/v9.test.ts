import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_STAKING_CONFIG } from "@restaker/core";
import type { PaidFileReader } from "@restaker/hedera";
import { afterAll, describe, expect, it, vi } from "vitest";
import { main, parseV9Args, parseV9Env, runV9, V9UsageError, type V9Deps } from "./v9.ts";

const SETTINGS: Record<string, string> = {
  "staking.periodMins": "1440",
  "staking.rewardHistory.numStoredPeriods": "365",
  "staking.perHbarRewardRate": "6849",
  "staking.startThreshold": "25000000000000000",
  "staking.rewardBalanceThreshold": "8500000000000000",
  "staking.maxStakeRewarded": "650000000000000000",
  "staking.minStake": "0",
  "staking.maxStake": "45000000000000000",
  "staking.requireMinStakeToReward": "false",
  "staking.fees.nodeRewardPercentage": "10",
  "scheduling.whitelist": "CryptoTransfer,CryptoUpdate",
  "scheduling.maxExpirationFutureSeconds": "5356800",
  "atomicBatch.isEnabled": "true",
  "atomicBatch.maxNumberOfTransactions": "50",
  "hooks.hooksEnabled": "false",
  "ledger.transfers.maxLen": "10",
};
/**
 * ServicesConfigurationList wire bytes. Hand-encoded because @hiero-ledger/proto is not an agent
 * dependency; packages/hedera's tests check the decoder against the proto package's encoder.
 */
function varint(n: number): number[] {
  const out: number[] = [];
  for (; n >= 0x80; n = Math.floor(n / 0x80)) out.push((n % 0x80) | 0x80);
  return [...out, n];
}
const field = (tag: number, body: number[]) => [tag, ...varint(body.length), ...body];
const utf8 = (s: string) => [...new TextEncoder().encode(s)];
const encode = (s: Record<string, string>) =>
  Uint8Array.from(
    Object.entries(s).flatMap(([name, value]) =>
      field(0x0a, [...field(0x0a, utf8(name)), ...field(0x12, utf8(value))]),
    ),
  );
const FILE = encode(SETTINGS);

const ENV = {
  AGENT_ACCOUNT_ID: "0.0.9999",
  KMS_OPERATOR_KEY_ID: "alias/restaker-operator",
  AWS_REGION: "eu-west-1",
  DATABASE_URL: "postgres://x",
};
const NOW = new Date("2026-12-06T09:00:00Z");

const dir = mkdtempSync(join(tmpdir(), "restaker-v9-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

function fakes(bytes: Uint8Array = FILE, quote = 2_000n) {
  const contents = vi.fn(async () => ({ bytes, paymentTx: "0.0.9999-1796547600-000000000" }));
  const reader: PaidFileReader = { cost: vi.fn(async () => quote), contents, close: vi.fn() };
  const makeReader = vi.fn(async () => reader);
  const store = vi.fn(async () => ({ id: 7n, status: "inserted" as const }));
  const deps: V9Deps = {
    makeReader,
    store,
    readFile: (p) => readFileSync(p),
    engine: DEFAULT_STAKING_CONFIG,
    now: () => NOW,
  };
  return { deps, makeReader, store, contents, reader };
}

describe("arguments and environment", () => {
  it("defaults to a dry run on mainnet", () => {
    expect(parseV9Args(["--out", "e.json"])).toEqual({
      mode: "dry-run",
      out: "e.json",
      network: "mainnet",
      maxPayment: 10_000_000n,
      nodeAccountIds: [],
      store: true,
    });
    expect(parseV9Args(["--out", "e.json", "--execute", "--node", "0.0.3", "--node", "0.0.4"])).toMatchObject(
      {
        mode: "execute",
        nodeAccountIds: ["0.0.3", "0.0.4"],
      },
    );
  });

  it.each([
    [[]],
    [["--out", "e.json", "--execute", "--from-file", "x.bin"]],
    [["--out", "e.json", "--network", "previewnet"]],
    [["--out", "e.json", "--max-payment", "0"]],
    [["--out", "e.json", "--max-payment", "1.5"]],
    [["--out", "e.json", "--node", "3"]],
  ])("rejects %j", (argv) => {
    expect(() => parseV9Args(argv)).toThrow(V9UsageError);
  });

  it("reads the agent's env names and ignores the rest", () => {
    expect(parseV9Env({ ...ENV, OTHER: "1" })).toEqual({
      agentAccountId: "0.0.9999",
      kmsOperatorKeyId: "alias/restaker-operator",
      awsRegion: "eu-west-1",
      databaseUrl: "postgres://x",
    });
    expect(parseV9Env({})).toEqual({ awsRegion: "us-east-1" });
    expect(() => parseV9Env({ AGENT_ACCOUNT_ID: "9999" })).toThrow();
  });
});

describe("runV9", () => {
  it("dry run: plans without building a reader or storing", async () => {
    const f = fakes();
    const e = await runV9(parseV9Args(["--out", "x"]), parseV9Env({}), f.deps);
    expect(e.passed).toBeNull();
    expect(e.plan.missing).toEqual([
      "AGENT_ACCOUNT_ID",
      "KMS_OPERATOR_KEY_ID",
      "DATABASE_URL (or pass --no-store)",
    ]);
    expect(f.makeReader).not.toHaveBeenCalled();
    expect(f.store).not.toHaveBeenCalled();
  });

  it("execute: pays the quote, parses, compares, stores, and passes when the engine matches", async () => {
    const f = fakes();
    const e = await runV9(parseV9Args(["--out", "x", "--execute"]), parseV9Env(ENV), f.deps);
    expect(e.error).toBeUndefined();
    expect(f.contents).toHaveBeenCalledWith("0.0.121", 2_000n);
    expect(f.reader.close).toHaveBeenCalled();
    expect(e.query).toEqual({ paymentTinybar: 2_000n, paymentTx: "0.0.9999-1796547600-000000000" });
    expect(e.file).toMatchObject({ source: "mainnet:0.0.121", bytes: FILE.length, settingCount: 16 });
    expect(Buffer.from(e.file?.base64 ?? "", "base64")).toEqual(Buffer.from(FILE));
    expect(e.comparison?.equal).toBe(true);
    expect(e.effectiveConfig).toBeUndefined();
    expect(e.observations).toEqual({
      cryptoUpdateSchedulable: true,
      cryptoApproveAllowanceSchedulable: false,
      maxExpirationFutureSeconds: 5356800,
      atomicBatchEnabled: true,
      atomicBatchMaxTransactions: 50,
      hooksEnabled: false,
    });
    expect(f.store).toHaveBeenCalledWith(expect.anything(), {
      readAt: NOW,
      source: "mainnet:0.0.121",
      settings: SETTINGS,
      paymentTx: "0.0.9999-1796547600-000000000",
      sha256: e.file?.sha256,
    });
    expect(e.stored).toEqual({ id: 7n, status: "inserted" });
    expect(e.passed).toEqual({ parsed: true, stored: true, engineEquals: true, overall: true });
  });

  it("execute: records differences and the config-driven fallback", async () => {
    const f = fakes(encode({ ...SETTINGS, "staking.perHbarRewardRate": "5000" }));
    const e = await runV9(parseV9Args(["--out", "x", "--execute"]), parseV9Env(ENV), f.deps);
    expect(e.comparison?.differences.map((d) => [d.property, d.engine, d.network])).toEqual([
      ["staking.perHbarRewardRate", "6849", "5000"],
    ]);
    expect(e.effectiveConfig?.perHbarRewardRate).toBe(5000n);
    expect(e.passed).toEqual({ parsed: true, stored: true, engineEquals: false, overall: false });
  });

  it("execute: keeps the paid bytes in the evidence when they do not parse, and stores nothing", async () => {
    const f = fakes(Uint8Array.from([0x0b, 0x01]));
    const e = await runV9(parseV9Args(["--out", "x", "--execute"]), parseV9Env(ENV), f.deps);
    expect(e.error).toMatch(/NetworkConfigParseError/);
    expect(e.file?.base64).toBe("CwE=");
    expect(f.store).not.toHaveBeenCalled();
    expect(e.passed?.overall).toBe(false);
  });

  it("execute: refuses a quote above the limit without paying", async () => {
    const f = fakes(FILE, 20_000_000n);
    const e = await runV9(parseV9Args(["--out", "x", "--execute"]), parseV9Env(ENV), f.deps);
    expect(e.error).toMatch(/QueryCostExceededError/);
    expect(f.contents).not.toHaveBeenCalled();
    expect(e.file).toBeUndefined();
  });

  it("execute with --no-store: does not need DATABASE_URL and does not pass", async () => {
    const f = fakes();
    const env = parseV9Env({ ...ENV, DATABASE_URL: undefined });
    const e = await runV9(parseV9Args(["--out", "x", "--execute", "--no-store"]), env, f.deps);
    expect(e.plan.missing).toEqual([]);
    expect(f.store).not.toHaveBeenCalled();
    expect(e.passed).toEqual({ parsed: true, stored: false, engineEquals: true, overall: false });
  });
});

describe("main", () => {
  const lines: string[] = [];
  const write = (l: string) => lines.push(l);

  it("dry run writes evidence and exits 0 without a reader", async () => {
    const f = fakes();
    const out = join(dir, "dry", "v9.json");
    expect(await main(["--out", out], {}, f.deps, write)).toBe(0);
    const e = JSON.parse(readFileSync(out, "utf8")) as { mode: string; plan: { maxPaymentTinybar: string } };
    expect(e.mode).toBe("dry-run");
    expect(e.plan.maxPaymentTinybar).toBe("10000000");
    expect(f.makeReader).not.toHaveBeenCalled();
  });

  it("--execute without the payer env exits 64 and queries nothing", async () => {
    const f = fakes();
    const out = join(dir, "missing.json");
    expect(await main(["--out", out, "--execute"], { DATABASE_URL: "postgres://x" }, f.deps, write)).toBe(64);
    expect(f.makeReader).not.toHaveBeenCalled();
    expect(lines.at(-1)).toMatch(/AGENT_ACCOUNT_ID, KMS_OPERATOR_KEY_ID/);
  });

  it("--from-file parses saved bytes offline; bigints are written as exact strings", async () => {
    const f = fakes();
    const bin = join(dir, "0.0.121.bin");
    writeFileSync(bin, FILE);
    const out = join(dir, "from-file.json");
    expect(await main(["--out", out, "--from-file", bin], {}, f.deps, write)).toBe(0);
    const e = JSON.parse(readFileSync(out, "utf8")) as {
      values: { staking: { maxStakeRewarded: string } };
      stored: null;
      passed: { parsed: boolean; overall: boolean };
    };
    expect(e.values.staking.maxStakeRewarded).toBe("650000000000000000");
    expect(e.stored).toBeNull();
    expect(e.passed.parsed).toBe(true);
    expect(f.makeReader).not.toHaveBeenCalled();
    expect(f.store).not.toHaveBeenCalled();
  });

  it("exits 1 when the engine differs and 2 on an error", async () => {
    const differs = join(dir, "differs.bin");
    writeFileSync(differs, encode({ ...SETTINGS, "staking.maxStake": "1" }));
    expect(await main(["--out", join(dir, "d.json"), "--from-file", differs], {}, fakes().deps, write)).toBe(
      1,
    );
    const bad = join(dir, "bad.bin");
    writeFileSync(bad, "staking.periodMins=1440\n");
    expect(await main(["--out", join(dir, "b.json"), "--from-file", bad], {}, fakes().deps, write)).toBe(2);
  });

  it("execute end to end with fakes exits 0 on a pass", async () => {
    const f = fakes();
    expect(await main(["--out", join(dir, "exec.json"), "--execute"], ENV, f.deps, write)).toBe(0);
    expect(lines.some((l) => l.includes("PASS"))).toBe(true);
  });
});
