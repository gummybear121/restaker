import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { Transaction } from "@hiero-ledger/sdk";
import {
  AccountCreateTransaction,
  AccountUpdateTransaction,
  KeyList,
  PrivateKey,
  PublicKey,
  TransferTransaction,
  type Key,
} from "@hiero-ledger/sdk";
import { parseMirrorJson } from "@restaker/core";
import { Mirror, PUBLIC_TESTNET_MIRROR, keyShapeOf, mirrorKeyOf, type KmsLike } from "@restaker/hedera";
import { main, type DrillDeps } from "./rotation-drill.ts";
import type { Chain, SubmitOutcome } from "./testnet-staking/chain.ts";
import { TestnetMirror, mirrorTxId } from "./testnet-staking/mirror.ts";
import { NODES, NOT_FOUND } from "./testnet-staking/testnet-fixtures.ts";

/** Evidence JSON is walked freely in assertions. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Evidence = Record<string, any>;

const FUNDER = "0.0.5005";
const funderKey = PrivateKey.fromBytesED25519(new Uint8Array(32).fill(0x0f));

/** Public keys whose signature is on the transaction and verifies. */
function verifiedSigners(tx: Transaction): Set<string> {
  const out = new Set<string>();
  for (const byNode of tx.getSignatures().values())
    for (const pairs of byNode.values())
      for (const pk of pairs.keys()) if (pk.verifyTransaction(tx)) out.add(pk.toStringDer());
  return out;
}

function satisfied(key: Key, signers: Set<string>): boolean {
  if (key instanceof PublicKey) return signers.has(key.toStringDer());
  if (key instanceof KeyList) {
    const ok = key.toArray().filter((k) => satisfied(k, signers)).length;
    return ok >= (key.threshold ?? key.toArray().length);
  }
  return false;
}

/**
 * An in-memory testnet that checks signatures the way CryptoUpdateHandler and the payer check do: the
 * payer's key at precheck, the sender's key for a debit, and for a key change both the current and the
 * new key. Mirror responses follow the real shapes (account JSON with ProtobufEncoded key lists).
 */
class KeyTestnet {
  now = new Date("2026-12-06T09:00:00Z");
  readonly accounts = new Map<string, { key: Key; balance: bigint; deleted: boolean }>();
  readonly records = new Map<string, string>();
  readonly sent: { name: string; signers: string[]; status: string }[] = [];
  /** Break the network: key changes are accepted but not applied. */
  ignoreKeyUpdates = false;
  private next = 7_100_001;
  private seq = 0;

  constructor() {
    this.accounts.set(FUNDER, { key: funderKey.publicKey, balance: 10_000_000_000n, deleted: false });
  }

  mirror(): TestnetMirror {
    return new TestnetMirror(
      new Mirror([PUBLIC_TESTNET_MIRROR], { fetch: this.fetch, retry: { maxAttempts: 1 } }),
    );
  }

  readonly fetch: typeof fetch = async (input) => {
    const url = new URL(String(input));
    const path = `${url.pathname}${url.search}`;
    const ok = (body: string) => new Response(body, { status: 200 });
    if (path === "/api/v1/network/nodes?limit=25") return ok(NODES);
    const acct = /^\/api\/v1\/accounts\/(\d+\.\d+\.\d+)\?transactions=false$/.exec(path);
    if (acct?.[1]) {
      const a = this.accounts.get(acct[1]);
      if (!a) return new Response(NOT_FOUND, { status: 404 });
      const k = mirrorKeyOf(keyShapeOf(a.key));
      return ok(
        `{"account":"${acct[1]}","alias":null,"auto_renew_period":7776000,"balance":{"balance":${a.balance},"timestamp":"1796547600.000000000","tokens":[]},"created_timestamp":"1796547000.000000000","decline_reward":false,"deleted":${a.deleted},"ethereum_nonce":0,"evm_address":"0x0000000000000000000000000000000000000000","expiry_timestamp":null,"key":{"_type":"${k._type}","key":"${k.key}"},"max_automatic_token_associations":0,"memo":"","pending_reward":0,"receiver_sig_required":false,"staked_account_id":null,"staked_node_id":null,"stake_period_start":null,"transactions":[],"links":{"next":null}}`,
      );
    }
    const tx = /^\/api\/v1\/transactions\/([\d.]+-\d+-\d+)$/.exec(path);
    const rec = tx?.[1] ? this.records.get(tx[1]) : undefined;
    return rec ? ok(rec) : new Response(NOT_FOUND, { status: 404 });
  };

  chain(): Chain {
    return {
      submit: async (tx) => this.submit(tx),
      nodeAccountIds: () => ["0.0.3", "0.0.4", "0.0.5", "0.0.6", "0.0.7", "0.0.8", "0.0.9"],
      close: () => undefined,
    };
  }

  private record(txId: string, name: string, result: string, entity: string | null): void {
    this.seq += 1;
    this.records.set(
      txId,
      `{"transactions":[{"charged_tx_fee":500000,"consensus_timestamp":"1796547700.00000000${this.seq}","entity_id":${entity ? `"${entity}"` : "null"},"name":"${name}","nonce":0,"parent_consensus_timestamp":null,"result":"${result}","scheduled":false,"staking_reward_transfers":[],"transaction_id":"${txId}","transfers":[]}]}`,
    );
  }

  private submit(tx: Transaction): SubmitOutcome {
    const id = tx.transactionId;
    if (!id?.accountId) throw new Error("no transaction ID");
    const txId = mirrorTxId(id.toString());
    const signers = verifiedSigners(tx);
    const done = (name: string, status: string, reachedConsensus: boolean, entity: string | null = null) => {
      this.sent.push({ name, signers: [...signers].sort(), status });
      if (reachedConsensus) this.record(txId, name, status, entity);
      return { status, reachedConsensus };
    };
    const payer = this.accounts.get(id.accountId.toString());
    if (!payer) return done("?", "PAYER_ACCOUNT_NOT_FOUND", false);
    if (!satisfied(payer.key, signers)) return done("?", "INVALID_SIGNATURE", false);
    this.now = new Date(this.now.getTime() + 2_000);

    if (tx instanceof AccountCreateTransaction) {
      if (!tx.key) return done("CRYPTOCREATEACCOUNT", "KEY_REQUIRED", true);
      const account = `0.0.${this.next++}`;
      const initial = BigInt(tx.initialBalance?.toTinybars().toString() ?? "0");
      payer.balance -= initial;
      this.accounts.set(account, { key: tx.key, balance: initial, deleted: false });
      return done("CRYPTOCREATEACCOUNT", "SUCCESS", true, account);
    }
    if (tx instanceof AccountUpdateTransaction) {
      const target = tx.accountId?.toString() ?? "";
      const a = this.accounts.get(target);
      if (!a) return done("CRYPTOUPDATEACCOUNT", "INVALID_ACCOUNT_ID", true);
      if (tx.key) {
        if (!satisfied(a.key, signers) || !satisfied(tx.key, signers))
          return done("CRYPTOUPDATEACCOUNT", "INVALID_SIGNATURE", true, target);
        if (!this.ignoreKeyUpdates) a.key = tx.key;
      }
      return done("CRYPTOUPDATEACCOUNT", "SUCCESS", true, target);
    }
    if (tx instanceof TransferTransaction) {
      for (const t of tx.hbarTransfersList) {
        const a = this.accounts.get(t.accountId.toString());
        if (!a) return done("CRYPTOTRANSFER", "INVALID_ACCOUNT_ID", true);
        if (t.amount.isNegative() && !satisfied(a.key, signers))
          return done("CRYPTOTRANSFER", "INVALID_SIGNATURE", true);
      }
      for (const t of tx.hbarTransfersList) {
        const a = this.accounts.get(t.accountId.toString());
        if (a) a.balance += BigInt(t.amount.toTinybars().toString());
      }
      return done("CRYPTOTRANSFER", "SUCCESS", true);
    }
    return done("?", "NOT_SUPPORTED", false);
  }
}

/** A KmsLike backed by a local Ed25519 key (KMS returns SPKI DER, which for Ed25519 is Hedera's DER). */
function fakeKms(keys: Record<string, PrivateKey>): KmsLike {
  return {
    getPublicKey: async ({ KeyId }) => ({
      PublicKey: keys[KeyId] ? Buffer.from(keys[KeyId].publicKey.toStringDer(), "hex") : undefined,
    }),
    sign: async ({ KeyId, Message }) => ({ Signature: keys[KeyId]?.sign(Message) }),
  };
}

function harness(
  env: NodeJS.ProcessEnv = { TESTNET_FUNDER_ID: FUNDER, TESTNET_FUNDER_KEY: funderKey.toStringDer() },
) {
  const net = new KeyTestnet();
  const dir = mkdtempSync(join(tmpdir(), "rotation-drill-"));
  const out: string[] = [];
  let n = 0;
  const generated: PrivateKey[] = [];
  const kmsKey = PrivateKey.fromBytesED25519(new Uint8Array(32).fill(0x42));
  const deps: DrillDeps = {
    env,
    now: () => net.now,
    mirror: () => net.mirror(),
    chain: () => net.chain(),
    kms: () => fakeKms({ "alias/restaker-operator-next": kmsKey }),
    generateKey: () => {
      const k = PrivateKey.fromBytesED25519(new Uint8Array(32).fill(0x60 + n++));
      generated.push(k);
      return k;
    },
    stdout: (l) => out.push(l),
    stderr: (l) => out.push(l),
    sleep: async (ms) => void (net.now = new Date(net.now.getTime() + ms)),
  };
  const run = (...args: string[]) => main(args, deps);
  const evidence = (f: string) => parseMirrorJson(readFileSync(join(dir, f), "utf8")) as Evidence;
  return { net, dir, out, run, evidence, generated, kmsKey };
}

describe("rotation drill", () => {
  it("creates the account, rotates A→B with recovery+B, and proves A fails and B signs", async () => {
    const h = harness();
    expect(await h.run("--execute", "--out", join(h.dir, "e.json"))).toBe(0);
    const [opA, opB, recovery] = h.generated.map((k) => k.publicKey.toStringDer());
    expect(h.net.sent.map((s) => [s.name, s.status])).toEqual([
      ["CRYPTOCREATEACCOUNT", "SUCCESS"],
      ["CRYPTOUPDATEACCOUNT", "SUCCESS"],
      ["?", "INVALID_SIGNATURE"],
      ["CRYPTOTRANSFER", "SUCCESS"],
    ]);
    expect(h.net.sent[1]?.signers).toEqual([opB, recovery].sort());
    expect(h.net.sent[2]?.signers).toEqual([opA]);
    expect(h.net.sent[3]?.signers).toEqual([opB]);

    const e = h.evidence("e.json");
    expect(e["passed"]).toBe(true);
    expect(e["account"]).toBe("0.0.7100001");
    expect(e["keys"]).toMatchObject({ oldOperator: opA, newOperator: opB, recovery });
    expect(e["rotation"].payer).toBe("0.0.7100001");
    expect(e["verdict"].checks.every((c: { ok: boolean }) => c.ok)).toBe(true);
    const labels = e["reads"].map((r: { label: string }) => r.label);
    expect(labels).toEqual(["funder before", "account before rotation", "account after rotation"]);
    // The evidence holds public keys only.
    const raw = readFileSync(join(h.dir, "e.json"), "utf8");
    for (const k of h.generated) expect(raw).not.toContain(k.toStringRaw());
    expect(raw).not.toContain(funderKey.toStringRaw());
  });

  it("uses a KMS key as the new operator when --new-kms-key is given", async () => {
    const h = harness();
    expect(
      await h.run(
        "--execute",
        "--new-kms-key",
        "alias/restaker-operator-next",
        "--out",
        join(h.dir, "k.json"),
      ),
    ).toBe(0);
    const e = h.evidence("k.json");
    expect(e["keys"].newOperator).toBe(h.kmsKey.publicKey.toStringDer());
    expect(e["keys"].sources.newOperator).toBe("kms:alias/restaker-operator-next");
    expect(h.generated).toHaveLength(2);
  });

  it("fails (exit 1) when the network keeps the old key", async () => {
    const h = harness();
    h.net.ignoreKeyUpdates = true;
    expect(await h.run("--execute", "--out", join(h.dir, "f.json"))).toBe(1);
    const failed = h.evidence("f.json")["verdict"].checks.filter((c: { ok: boolean }) => !c.ok);
    expect(failed.map((c: { check: string }) => c.check)).toEqual([
      "after: key is 1 of {new operator, recovery}",
      "after: old operator key is gone from the key",
      "old operator key can no longer sign (INVALID_SIGNATURE)",
      "new operator key signs (SUCCESS)",
    ]);
  });

  it("dry run: builds create and rotation, sends nothing, needs no funder key", async () => {
    const h = harness({ TESTNET_FUNDER_ID: FUNDER });
    expect(await h.run("--out", join(h.dir, "d.json"))).toBe(0);
    expect(h.net.sent).toHaveLength(0);
    const text = h.out.join("\n");
    expect(text).toMatch(/\[dry run\] create: 0\.0\.5005-/);
    expect(text).toMatch(/\[dry run\] rotate \(preview for account 0\.0\.0\): new key threshold 1 of/);
    expect(text).toMatch(/new key threshold 1 of .* satisfied by 2 signature/);
    expect(text).toMatch(/DRY RUN: nothing was sent/);
    const e = h.evidence("d.json");
    expect(e["executed"]).toBe(false);
    expect(e["passed"]).toBeUndefined();
    expect(e["steps"][1].summary.kind).toBe("CryptoUpdateAccount");
  });

  it("refuses --execute without the funder key, and bad arguments", async () => {
    expect(await harness({ TESTNET_FUNDER_ID: FUNDER }).run("--execute")).toBe(64);
    expect(await harness().run("--initial-hbar", "0")).toBe(64);
    expect(await harness().run("--bogus")).toBe(64);
    const h = harness();
    expect(
      await h.run(
        "--execute",
        "--old-kms-key",
        "alias/restaker-operator-next",
        "--new-kms-key",
        "alias/restaker-operator-next",
      ),
    ).toBe(2);
    expect(h.out.join("\n")).toMatch(/current operator key: nothing to rotate/);
    expect(h.net.sent).toHaveLength(0);
  });
});
