import { describe, expect, it } from "vitest";
import { KeyList, PrivateKey, Transaction } from "@hiero-ledger/sdk";
import { derivedKey, funderFromEnv } from "./env.ts";
import { mirrorTxId } from "./mirror.ts";
import { onlySigner } from "./steps.ts";
import {
  createAccount,
  describeKey,
  describeTx,
  memoUpdate,
  moveStake,
  signWith,
  tinybarTransfer,
  zeroValueTransfer,
  type TxFrame,
} from "./tx.ts";

const Y = "0.0.5005";
const X = "0.0.7001";
const yKey = PrivateKey.fromBytesED25519(new Uint8Array(32).fill(7));
const frame: TxFrame = {
  payer: Y,
  validStart: new Date("2026-12-08T00:10:00.123Z"),
  nodeAccountIds: ["0.0.3", "0.0.4"],
  maxFeeTinybar: 100_000_000n,
  memo: "restaker:v7:pair",
};

describe("V7 trigger transactions", () => {
  it("[{X,0},{Y,0}]: payer Y, both entries 0 on the wire, signed only by Y on every node", async () => {
    const tx = await signWith(zeroValueTransfer(frame, [X, Y]), [yKey]);
    const s = describeTx(tx);
    expect(s).toMatchObject({
      kind: "CryptoTransfer",
      transactionId: `${Y}-1796688600-123000000`,
      payer: Y,
      nodeAccountIds: ["0.0.3", "0.0.4"],
      maxFeeTinybar: "100000000",
      memo: "restaker:v7:pair",
      validDurationSeconds: 120,
      transfers: [
        { account: Y, amount: "0" },
        { account: X, amount: "0" },
      ],
      signers: [yKey.publicKey.toStringDer()],
    });
    const decoded = Transaction.fromBytes(tx.toBytes());
    expect(yKey.publicKey.verifyTransaction(decoded)).toBe(true);
    expect(() => onlySigner(yKey.publicKey.toStringDer())(s)).not.toThrow();
  });

  it("[{X,0}]: a single 0-value entry for X, nothing for the payer", async () => {
    const s = describeTx(await signWith(zeroValueTransfer(frame, [X]), [yKey]));
    expect(s.transfers).toEqual([{ account: X, amount: "0" }]);
    expect(s.payer).toBe(Y);
    expect(s.signers).toEqual([yKey.publicKey.toStringDer()]);
  });

  it("fallback: 1 tinybar from Y to X", () => {
    const s = describeTx(tinybarTransfer(frame, Y, X));
    expect(s.transfers).toEqual([
      { account: Y, amount: "-1" },
      { account: X, amount: "1" },
    ]);
    expect(s.signers).toEqual([]);
  });

  it("refuses empty or repeated transfer lists and non-positive amounts", () => {
    expect(() => zeroValueTransfer(frame, [])).toThrow(/at least one/);
    expect(() => zeroValueTransfer(frame, [X, X])).toThrow(/twice/);
    expect(() => tinybarTransfer(frame, Y, X, 0n)).toThrow(RangeError);
  });

  it("the only-signer guard rejects a second signature (X must never sign)", async () => {
    const xKey = PrivateKey.fromBytesED25519(new Uint8Array(32).fill(9));
    const s = describeTx(await signWith(zeroValueTransfer(frame, [X, Y]), [yKey, xKey]));
    expect(s.signers).toHaveLength(2);
    expect(() => onlySigner(yKey.publicKey.toStringDer())(s)).toThrow(/exactly one signature/);
  });
});

describe("account creation and updates", () => {
  it("creates an account staked to a node at creation, with the given key and balance", () => {
    const pub = PrivateKey.fromBytesED25519(new Uint8Array(32).fill(1)).publicKey;
    const s = describeTx(
      createAccount(frame, {
        key: pub,
        initialBalanceTinybar: 10_00000000n,
        stakedNodeId: 0,
        accountMemo: "restaker V7 pair",
      }),
    );
    expect(s.kind).toBe("CryptoCreateAccount");
    expect(s.create).toEqual({
      key: pub.toStringDer(),
      initialBalanceTinybar: "1000000000",
      stakedNodeId: 0,
      accountMemo: "restaker V7 pair",
    });
  });

  it("an unstaked account has no staked node", () => {
    const pub = yKey.publicKey;
    const s = describeTx(createAccount(frame, { key: pub, initialBalanceTinybar: 1n, accountMemo: "m" }));
    expect(s.create?.stakedNodeId).toBeNull();
  });

  it("V8 move sets only accountId and stakedNodeId", () => {
    const s = describeTx(moveStake(frame, X, 3));
    expect(s.kind).toBe("CryptoUpdateAccount");
    expect(s.update).toEqual({ account: X, stakedNodeId: 3, accountMemo: null });
  });

  it("V2(b): the 2-of-2 update carries two signatures, the single-key update one; bodies are the same size", async () => {
    const second = derivedKey(yKey, "restaker:v2b:second-key");
    const kl = new KeyList([yKey.publicKey, second.publicKey], 2);
    expect(describeKey(kl)).toBe(
      `threshold 2 of [${yKey.publicKey.toStringDer()}, ${second.publicKey.toStringDer()}]`,
    );
    const one = describeTx(await signWith(memoUpdate(frame, "0.0.7001", "restaker V2b updated"), [yKey]));
    const two = describeTx(
      await signWith(memoUpdate(frame, "0.0.7002", "restaker V2b updated"), [yKey, second]),
    );
    expect(one.signers).toHaveLength(1);
    expect(two.signers).toEqual([yKey.publicKey.toStringDer(), second.publicKey.toStringDer()].sort());
    expect(one.update).toEqual({
      account: "0.0.7001",
      stakedNodeId: null,
      accountMemo: "restaker V2b updated",
    });
    expect(one.bodySizeBytes).toBe(two.bodySizeBytes);
  });

  it("describeTx needs a frozen transaction", async () => {
    const { TransferTransaction } = await import("@hiero-ledger/sdk");
    expect(() => describeTx(new TransferTransaction())).toThrow(/frozen/);
  });
});

describe("keys and IDs", () => {
  it("derives a stable second key that differs by label and from the funder key", () => {
    const a = derivedKey(yKey, "restaker:v2b:second-key");
    expect(derivedKey(yKey, "restaker:v2b:second-key").toStringRaw()).toBe(a.toStringRaw());
    expect(derivedKey(yKey, "other").toStringRaw()).not.toBe(a.toStringRaw());
    expect(a.publicKey.toStringDer()).not.toBe(yKey.publicKey.toStringDer());
  });

  it("reads the funder from env; the key is required only with --execute", () => {
    expect(() => funderFromEnv({}, false)).toThrow(/TESTNET_FUNDER_ID/);
    expect(() => funderFromEnv({ TESTNET_FUNDER_ID: "0.0.5005" }, true)).toThrow(/TESTNET_FUNDER_KEY/);
    const dry = funderFromEnv({ TESTNET_FUNDER_ID: "0.0.5005" }, false);
    expect(dry).toMatchObject({ accountId: "0.0.5005", key: undefined, placeholder: true });
    expect(() =>
      funderFromEnv({ TESTNET_FUNDER_ID: "0.0.5005", TESTNET_FUNDER_KEY: "not-a-key" }, true),
    ).toThrow(/^TESTNET_FUNDER_KEY is not a DER-encoded private key/);
    const real = funderFromEnv(
      { TESTNET_FUNDER_ID: "0.0.5005", TESTNET_FUNDER_KEY: yKey.toStringDer() },
      true,
    );
    expect(real.publicKey.toStringDer()).toBe(yKey.publicKey.toStringDer());
    expect(real.placeholder).toBe(false);
  });

  it("converts SDK transaction IDs to the mirror form", () => {
    expect(mirrorTxId("0.0.5005@1796688600.123")).toBe("0.0.5005-1796688600-000000123");
    expect(mirrorTxId("0.0.5005@1796688600.000000123")).toBe("0.0.5005-1796688600-000000123");
    expect(() => mirrorTxId("0.0.5005-1-2")).toThrow();
  });
});
