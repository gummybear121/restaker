import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { PrivateKey } from "@hiero-ledger/sdk";
import type { Chain } from "./chain.ts";
import type { Funder } from "./env.ts";
import { FakeTestnet } from "./fake-testnet.ts";
import { BaseStateSchema, emptyBase, StateStore, type BaseState } from "./state.ts";
import {
  NotYetError,
  PreconditionError,
  Session,
  recordRates,
  requireSnapshot,
  submitStep,
  type StageContext,
  type StepPlan,
} from "./steps.ts";
import { tinybarTransfer } from "./tx.ts";

const FUNDER = "0.0.5005";
const key = PrivateKey.fromBytesED25519(new Uint8Array(32).fill(3));
const funder: Funder = { accountId: FUNDER, key, publicKey: key.publicKey, placeholder: false };

function setup(opts: { execute?: boolean; at?: string } = {}) {
  const net = new FakeTestnet({ funder: FUNDER, now: new Date(opts.at ?? "2026-12-08T12:00:00Z") });
  const path = join(mkdtempSync(join(tmpdir(), "v7v8-steps-")), "state.json");
  const store = new StateStore<BaseState>(path, BaseStateSchema);
  const chain = net.chain();
  const ctx: StageContext = {
    now: () => net.now,
    execute: opts.execute ?? true,
    mirror: net.mirror(),
    chain,
    funder,
    log: () => undefined,
    sleep: async (ms) => void (net.now = new Date(net.now.getTime() + ms)),
    mirrorWaitMs: 10_000,
  };
  const state = emptyBase(FUNDER, net.now);
  net.accounts.set("0.0.7001", {
    id: "0.0.7001",
    balance: 0n,
    node: null,
    start: null,
    memo: "",
    created: "1.000000000",
  });
  return { net, path, store, ctx, chain, s: new Session(ctx, store, state) };
}

function loaded(store: StateStore<BaseState>): BaseState {
  const st = store.load();
  if (!st) throw new Error("no state file");
  return st;
}

const plan: StepPlan = {
  key: "pay",
  maxFeeTinybar: 100_000_000n,
  memo: "test",
  build: (f) => tinybarTransfer(f, FUNDER, "0.0.7001"),
  signers: () => [key],
};

describe("submitStep", () => {
  it("dry run: builds and signs, sends nothing, writes no state", async () => {
    const { net, path, s } = setup({ execute: false });
    const out = await submitStep(s, plan);
    expect(out.kind).toBe("dry-run");
    if (out.kind === "dry-run") expect(out.summary.signers).toEqual([key.publicKey.toStringDer()]);
    expect(net.sent).toHaveLength(0);
    expect(existsSync(path)).toBe(false);
  });

  it("saves the step as pending BEFORE sending, then final with the mirror record", async () => {
    const { net, path, s, chain } = setup();
    let pendingOnDisk: unknown;
    s.ctx.chain = {
      submit: async (tx) => {
        pendingOnDisk = JSON.parse(readFileSync(path, "utf8")).steps.pay.status;
        return chain.submit(tx);
      },
      close: () => undefined,
    } satisfies Chain;
    const out = await submitStep(s, plan);
    expect(pendingOnDisk).toBe("pending");
    expect(out.kind).toBe("final");
    const saved = JSON.parse(readFileSync(path, "utf8")) as BaseState;
    expect(saved.steps["pay"]).toMatchObject({ status: "SUCCESS", txId: net.sent[0]?.transactionId });
    expect(saved.steps["pay"]?.mirror?.text).toContain('"result":"SUCCESS"');
  });

  it("is idempotent: a final step is never sent again", async () => {
    const { net, s } = setup();
    await submitStep(s, plan);
    const again = await submitStep(s, plan);
    expect(again.kind).toBe("final");
    expect(net.sent).toHaveLength(1);
  });

  it("recovers a send whose response was lost: the re-run finds the record and does not resend", async () => {
    const { net, path, store, ctx } = setup();
    net.dropNextResponse = true;
    await expect(submitStep(new Session(ctx, store, emptyBase(FUNDER, net.now)), plan)).rejects.toThrow(
      /socket hang up/,
    );
    const state = loaded(store);
    expect(state.steps["pay"]?.status).toBe("pending");
    const out = await submitStep(new Session(ctx, store, state), plan);
    expect(out.kind === "final" && out.step.status).toBe("SUCCESS");
    expect(net.sent).toHaveLength(1);
    expect((JSON.parse(readFileSync(path, "utf8")) as BaseState).steps["pay"]?.status).toBe("SUCCESS");
  });

  it("a pending attempt the mirror never saw: refuses while it may be in flight, retries after expiry", async () => {
    const { net, store, ctx } = setup();
    net.dropNextResponse = true;
    net.mirrorLagging = true;
    await expect(submitStep(new Session(ctx, store, emptyBase(FUNDER, net.now)), plan)).rejects.toThrow();
    // Pretend the transaction never reached consensus at all.
    net.records.clear();
    net.mirrorLagging = false;
    const s1 = new Session(ctx, store, loaded(store));
    await expect(submitStep(s1, plan)).rejects.toBeInstanceOf(NotYetError);
    net.now = new Date(net.now.getTime() + 301_000);
    const s2 = new Session(ctx, store, loaded(store));
    const out = await submitStep(s2, plan);
    expect(out.kind === "final" && out.step.status).toBe("SUCCESS");
    expect(s2.state.abandoned.map((a) => a.status)).toEqual(["expired-unseen"]);
    expect(net.sent).toHaveLength(2);
    expect(net.sent[0]?.transactionId).not.toBe(net.sent[1]?.transactionId);
  });

  it("records a precheck refusal as final, without waiting for a record", async () => {
    const { net, s } = setup();
    const refusing = new FakeTestnet({
      funder: FUNDER,
      now: net.now,
      precheck: () => "INVALID_ACCOUNT_AMOUNTS",
    });
    s.ctx.chain = refusing.chain();
    const out = await submitStep(s, plan);
    expect(out.kind === "final" && out.step).toMatchObject({
      status: "INVALID_ACCOUNT_AMOUNTS",
      precheck: true,
    });
    expect(await submitStep(s, plan)).toMatchObject({ kind: "final" });
    expect(refusing.sent).toHaveLength(1);
  });

  it("refuses to send what the plan's check rejects", async () => {
    const { net, s } = setup();
    await expect(
      submitStep(s, {
        ...plan,
        check: () => {
          throw new Error("wrong signer");
        },
      }),
    ).rejects.toThrow(/wrong signer/);
    expect(net.sent).toHaveLength(0);
  });

  it("a transient precheck refusal (BUSY) is not the answer: the attempt is abandoned and a re-run retries", async () => {
    const { net, s } = setup();
    let busy = true;
    const flaky = new FakeTestnet({
      funder: FUNDER,
      now: net.now,
      precheck: () => (busy ? "BUSY" : undefined),
    });
    flaky.accounts.set("0.0.7001", {
      id: "0.0.7001",
      balance: 0n,
      node: null,
      start: null,
      memo: "",
      created: "1.000000000",
    });
    s.ctx.chain = flaky.chain();
    await expect(submitStep(s, plan)).rejects.toThrow(/BUSY.*re-run/);
    expect(s.state.steps["pay"]).toBeUndefined();
    expect(s.state.abandoned.map((a) => a.status)).toEqual(["BUSY"]);
    busy = false;
    s.ctx.mirror = flaky.mirror();
    const out = await submitStep(s, plan);
    expect(out.kind === "final" && out.step.status).toBe("SUCCESS");
    expect(flaky.sent).toHaveLength(2);
  });

  it("freezes only for nodes the client can reach", async () => {
    const { s, chain } = setup({ execute: false });
    s.ctx.chain = { ...chain, nodeAccountIds: () => ["0.0.4", "0.0.9", "0.0.99"] };
    const out = await submitStep(s, plan);
    expect(out.kind === "dry-run" && out.summary.nodeAccountIds).toEqual(["0.0.4", "0.0.9"]);
  });
});

describe("testnetChain", () => {
  it("knows the SDK's testnet address book (no network call)", async () => {
    const { testnetChain } = await import("./chain.ts");
    const c = testnetChain();
    try {
      expect(c.nodeAccountIds?.()).toEqual(expect.arrayContaining(["0.0.3", "0.0.4"]));
    } finally {
      c.close();
    }
  });
});

describe("timing gates", () => {
  it("waits 5 minutes past 00:00 UTC and for the mirror to show the new period", async () => {
    const early = setup({ at: "2026-12-08T00:03:00Z" });
    await expect(requireSnapshot(early.s)).rejects.toThrow(/2026-12-08T00:05:00.000Z/);
    const lag = setup({ at: "2026-12-08T00:06:00Z" });
    lag.net.stakePeriodLag = 1;
    await expect(requireSnapshot(lag.s)).rejects.toBeInstanceOf(NotYetError);
    const ok = setup({ at: "2026-12-08T00:06:00Z" });
    expect(await requireSnapshot(ok.s)).toBe(20795);
  });

  it("refuses a testnet whose staking period is not one day", async () => {
    const t = setup({ at: "2026-12-08T00:06:00Z" });
    const base = t.net.fetch;
    const patched: typeof fetch = async (input, init) => {
      const res = await base(input, init);
      if (!String(input).endsWith("/network/stake")) return res;
      return new Response(
        (await res.text()).replace('"staking_period_duration":1440', '"staking_period_duration":1'),
      );
    };
    const { Mirror, PUBLIC_TESTNET_MIRROR } = await import("@restaker/hedera");
    const { TestnetMirror } = await import("./mirror.ts");
    t.s.ctx.mirror = new TestnetMirror(
      new Mirror([PUBLIC_TESTNET_MIRROR], { fetch: patched, retry: { maxAttempts: 1 } }),
    );
    await expect(requireSnapshot(t.s)).rejects.toBeInstanceOf(PreconditionError);
  });

  it("stores published rates under the period that ended", async () => {
    const t = setup({ at: "2026-12-08T09:00:00Z" });
    await recordRates(t.s, "x");
    expect(t.s.state.rates["0:20794"]).toBe("458");
    expect(t.s.state.rates["3:20794"]).toBe("455");
  });
});
