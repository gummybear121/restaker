import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { proto } from "@hiero-ledger/proto";
import {
  AccountId,
  AccountUpdateTransaction,
  KeyList,
  PrivateKey,
  Timestamp,
  Transaction,
  TransactionId,
  TransferTransaction,
} from "@hiero-ledger/sdk";
import type { PublicKey } from "@hiero-ledger/sdk";
import { describe, expect, it } from "vitest";
import type { LedgerSigner } from "../tx/ledger-message.ts";
import {
  RotationError,
  decodeKeyProtobuf,
  decodeMirrorKey,
  describeKeyShape,
  encodeKeyProtobuf,
  evaluateOperatorRotation,
  inspectOperatorRotation,
  keyShapeOf,
  mirrorKeyOf,
  operatorRotationTx,
  signOperatorRotation,
  type OperatorRotationSpec,
} from "./rotation.ts";

const key = (fill: number) => PrivateKey.fromBytesED25519(new Uint8Array(32).fill(fill));
const opA = key(0xa1);
const opB = key(0xb2);
const recovery = key(0x5c);
const ecdsa = PrivateKey.fromBytesECDSA(new Uint8Array(32).fill(0x0e));
const local = (k: PrivateKey): LedgerSigner => ({
  publicKey: k.publicKey.toStringDer(),
  sign: async (b) => k.sign(b),
});

const ACCOUNT = "0.0.9000123";
const spec: OperatorRotationSpec = {
  accountId: ACCOUNT,
  oldOperatorKey: opA.publicKey.toStringDer(),
  newOperatorKey: opB.publicKey.toStringDer(),
  recoveryKey: recovery.publicKey.toStringDer(),
  validStart: new Date("2026-12-06T08:00:00Z"),
  nodeAccountIds: ["0.0.3", "0.0.4"],
};
const keys = { ...spec };

/** Signs a frozen copy of the rotation with any keys (for refusal cases the builder will not produce). */
async function signedWith(tx: Transaction, ...ks: PrivateKey[]): Promise<Uint8Array> {
  for (const k of ks) await tx.sign(k);
  return tx.toBytes();
}

describe("operatorRotationTx", () => {
  it("is a CryptoUpdate of the account, paid by it, setting only the key to 1 of [new, recovery]", () => {
    const tx = operatorRotationTx(spec);
    expect(tx.isFrozen()).toBe(true);
    const rt = Transaction.fromBytes(tx.toBytes()) as AccountUpdateTransaction;
    expect(rt).toBeInstanceOf(AccountUpdateTransaction);
    expect(rt.accountId?.toString()).toBe(ACCOUNT);
    expect(rt.transactionId?.accountId?.toString()).toBe(ACCOUNT);
    expect(rt.transactionId?.validStart?.toDate().toISOString()).toBe("2026-12-06T08:00:00.000Z");
    expect(rt.nodeAccountIds?.map(String)).toEqual(["0.0.3", "0.0.4"]);
    expect(rt.maxTransactionFee?.toTinybars().toString()).toBe("100000000");
    const k = rt.key as KeyList;
    expect(k).toBeInstanceOf(KeyList);
    expect(k.threshold).toBe(1);
    expect(k.toArray().map((x) => (x as PublicKey).toStringDer())).toEqual([
      opB.publicKey.toStringDer(),
      recovery.publicKey.toStringDer(),
    ]);
    expect(rt.stakedNodeId).toBeNull();
    expect(rt.accountMemo).toBeNull();
    expect(rt.receiverSignatureRequired).toBeNull();
  });

  it("refuses a new key equal to the old key, equal to the recovery key, or old = recovery", () => {
    expect(() => operatorRotationTx({ ...spec, newOperatorKey: spec.oldOperatorKey })).toThrow(
      /current operator key/,
    );
    expect(() => operatorRotationTx({ ...spec, newOperatorKey: spec.recoveryKey })).toThrow(
      /differ from the recovery key/,
    );
    expect(() => operatorRotationTx({ ...spec, oldOperatorKey: spec.recoveryKey })).toThrow(
      /equals the recovery key/,
    );
    expect(() => operatorRotationTx({ ...spec, newOperatorKey: "zz" })).toThrow(RotationError);
    expect(() => operatorRotationTx({ ...spec, nodeAccountIds: [] })).toThrow(/node account/);
  });
});

describe("signOperatorRotation", () => {
  it("is signed by the recovery key and the new key; the old key is not needed", async () => {
    const signed = await signOperatorRotation(spec, { recovery: local(recovery), newOperator: local(opB) });
    expect(signed.transactionId).toBe("0.0.9000123-1796544000-000000000");
    expect(signed.view.signedBy).toEqual(
      [recovery.publicKey.toStringDer(), opB.publicKey.toStringDer()].sort(),
    );
    expect(signed.view.signedBy).not.toContain(opA.publicKey.toStringDer());
    const [payer, current, next] = signed.view.required;
    expect(payer).toMatchObject({ role: "payer", satisfiedBy: [recovery.publicKey.toStringDer()] });
    expect(current).toMatchObject({ role: "current key", satisfiedBy: [recovery.publicKey.toStringDer()] });
    expect(next?.role).toBe("new key");
    expect(next?.satisfiedBy).toHaveLength(2);
    // Every signature verifies on every node's copy of the body.
    const rt = Transaction.fromBytes(signed.bytes);
    expect(recovery.publicKey.verifyTransaction(rt)).toBe(true);
    expect(opB.publicKey.verifyTransaction(rt)).toBe(true);
  });

  it("works with an ECDSA secp256k1 new key (the KMS alternative recipe)", async () => {
    const s = { ...spec, newOperatorKey: ecdsa.publicKey.toStringDer() };
    const signed = await signOperatorRotation(s, { recovery: local(recovery), newOperator: local(ecdsa) });
    expect(signed.view.newKey.keys).toContain(ecdsa.publicKey.toStringDer());
  });

  it("refuses signers whose public keys are not the spec's keys", async () => {
    await expect(
      signOperatorRotation(spec, { recovery: local(opA), newOperator: local(opB) }),
    ).rejects.toThrow(/recovery signer/);
    await expect(
      signOperatorRotation(spec, { recovery: local(recovery), newOperator: local(opA) }),
    ).rejects.toThrow(/new operator signer/);
  });

  it("refuses a signer whose signature does not verify", async () => {
    const bad: LedgerSigner = {
      publicKey: opB.publicKey.toStringDer(),
      sign: async () => new Uint8Array(64),
    };
    await expect(signOperatorRotation(spec, { recovery: local(recovery), newOperator: bad })).rejects.toThrow(
      /does not verify/,
    );
  });
});

describe("inspectOperatorRotation refusals", () => {
  it("refuses bytes without the new key's signature", async () => {
    const bytes = await signedWith(operatorRotationTx(spec), recovery);
    expect(() => inspectOperatorRotation(bytes, keys)).toThrow(/new key must sign/);
  });

  it("refuses bytes without the recovery key's signature, even with the old operator's", async () => {
    const bytes = await signedWith(operatorRotationTx(spec), opB, opA);
    expect(() => inspectOperatorRotation(bytes, keys)).toThrow(/recovery key has not signed/);
  });

  it("refuses a key list that keeps the old key, a 2-of-2, another account, or another payer", async () => {
    const frame = (tx: AccountUpdateTransaction, payer = ACCOUNT) =>
      tx
        .setTransactionId(
          TransactionId.withValidStart(AccountId.fromString(payer), Timestamp.fromDate(spec.validStart)),
        )
        .setNodeAccountIds([AccountId.fromString("0.0.3")])
        .freeze();
    const pk = (k: PrivateKey) => k.publicKey;
    const cases: [AccountUpdateTransaction, RegExp][] = [
      [
        new AccountUpdateTransaction()
          .setAccountId(ACCOUNT)
          .setKey(new KeyList([pk(opB), pk(recovery), pk(opA)], 1)),
        /1 of \[new operator, recovery\]/,
      ],
      [
        new AccountUpdateTransaction().setAccountId(ACCOUNT).setKey(new KeyList([pk(opB), pk(recovery)], 2)),
        /threshold 1/,
      ],
      [new AccountUpdateTransaction().setAccountId(ACCOUNT).setKey(pk(opB)), /threshold 1/],
      [
        new AccountUpdateTransaction()
          .setAccountId("0.0.9000999")
          .setKey(new KeyList([pk(opB), pk(recovery)], 1)),
        /expected 0\.0\.9000123/,
      ],
      [
        new AccountUpdateTransaction()
          .setAccountId(ACCOUNT)
          .setKey(new KeyList([pk(opB), pk(recovery)], 1))
          .setStakedNodeId(3),
        /changes only the key; also sets stakedNodeId/,
      ],
    ];
    for (const [tx, err] of cases) {
      const bytes = await signedWith(frame(tx), recovery, opB);
      expect(() => inspectOperatorRotation(bytes, keys)).toThrow(err);
    }
    const otherPayer = await signedWith(
      frame(
        new AccountUpdateTransaction().setAccountId(ACCOUNT).setKey(new KeyList([pk(opB), pk(recovery)], 1)),
        "0.0.5005",
      ),
      recovery,
      opB,
    );
    expect(() => inspectOperatorRotation(otherPayer, keys)).toThrow(/rotated account must pay/);
  });

  it("refuses anything but a CryptoUpdate", async () => {
    const tx = new TransferTransaction()
      .setTransactionId(
        TransactionId.withValidStart(AccountId.fromString(ACCOUNT), Timestamp.fromDate(spec.validStart)),
      )
      .setNodeAccountIds([AccountId.fromString("0.0.3")])
      .addHbarTransfer(ACCOUNT, -1)
      .addHbarTransfer("0.0.98", 1)
      .freeze();
    expect(() => inspectOperatorRotation(tx.toBytes(), keys)).toThrow(/not a CryptoUpdate/);
  });
});

describe("key encoding (mirror ProtobufEncoded)", () => {
  const agentKey = (op: PrivateKey) => new KeyList([op.publicKey, recovery.publicKey], 1);

  it("matches @hiero-ledger/proto's encoding of the SDK key, both ways", () => {
    for (const k of [
      agentKey(opA),
      new KeyList([ecdsa.publicKey, recovery.publicKey], 1),
      new KeyList([opA.publicKey, new KeyList([opB.publicKey, recovery.publicKey], 2)]),
    ]) {
      const expected = proto.Key.encode(k._toProtobufKey()).finish();
      const shape = keyShapeOf(k);
      expect(Buffer.from(encodeKeyProtobuf(shape)).toString("hex")).toBe(
        Buffer.from(expected).toString("hex"),
      );
      expect(decodeKeyProtobuf(expected)).toEqual(shape);
    }
  });

  it("round-trips a real mainnet ProtobufEncoded key byte for byte", () => {
    const crawl = readFileSync(
      fileURLToPath(
        new URL("../../../core/test/fixtures/mainnet/pd-20792/crawl-10k-page1.json", import.meta.url),
      ),
      "utf8",
    );
    const hexes = [...crawl.matchAll(/"_type":"ProtobufEncoded","key":"([0-9a-f]+)"/g)].map(
      (m) => m[1] ?? "",
    );
    expect(hexes.length).toBeGreaterThan(0);
    for (const hex of hexes.slice(0, 20)) {
      const shape = decodeMirrorKey({ _type: "ProtobufEncoded", key: hex });
      expect(Buffer.from(encodeKeyProtobuf(shape)).toString("hex")).toBe(hex);
    }
  });

  it("decodes single keys as the mirror shows them, and refuses junk", () => {
    expect(decodeMirrorKey({ _type: "ED25519", key: opA.publicKey.toStringRaw() })).toEqual({
      type: "ED25519",
      der: opA.publicKey.toStringDer(),
    });
    expect(mirrorKeyOf(keyShapeOf(ecdsa.publicKey))._type).toBe("ECDSA_SECP256K1");
    expect(() => decodeMirrorKey({ _type: "ED25519", key: "00" })).toThrow(/ED25519 key of 1 bytes/);
    expect(() => decodeMirrorKey({ _type: "RSA", key: "" })).toThrow(/unsupported mirror key type/);
    expect(() => decodeKeyProtobuf(Uint8Array.from([0x0a, 0x00]))).toThrow(/unsupported key kind/);
    expect(() => decodeKeyProtobuf(Uint8Array.from([0x2a, 0x05, 0x08]))).toThrow(/runs past the end/);
    expect(() => decodeKeyProtobuf(new Uint8Array())).toThrow(/empty Key/);
  });

  it("describes a key list readably", () => {
    expect(describeKeyShape(keyShapeOf(agentKey(opA)))).toBe(
      `threshold 1 of [${opA.publicKey.toStringDer()}, ${recovery.publicKey.toStringDer()}]`,
    );
  });
});

/** Mirror account JSON shaped like packages/core/test/fixtures/mainnet/pd-20792/account-*.json. */
function mirrorAccount(id: string, k: KeyList | PublicKey, deleted = false): string {
  const mk = mirrorKeyOf(keyShapeOf(k));
  return `{"account":"${id}","alias":null,"auto_renew_period":7776000,"balance":{"balance":99542316,"timestamp":"1796544100.112233445","tokens":[]},"created_timestamp":"1796543990.000111222","decline_reward":false,"deleted":${deleted},"ethereum_nonce":0,"evm_address":"0x000000000000000000000000000000000089547b","expiry_timestamp":"1804319990.000111222","key":{"_type":"${mk._type}","key":"${mk.key}"},"max_automatic_token_associations":0,"memo":"","pending_reward":0,"receiver_sig_required":false,"staked_account_id":null,"staked_node_id":null,"stake_period_start":null,"links":{"next":null}}`;
}

describe("evaluateOperatorRotation", () => {
  const before = mirrorAccount(ACCOUNT, new KeyList([opA.publicKey, recovery.publicKey], 1));
  const after = mirrorAccount(ACCOUNT, new KeyList([opB.publicKey, recovery.publicKey], 1));
  const good = {
    ...keys,
    before,
    after,
    rotationResult: "SUCCESS",
    oldOperatorProbe: "INVALID_SIGNATURE",
    newOperatorProbe: "SUCCESS",
  };

  it("passes when the key changed, the ID did not, the old key fails and the new key works", () => {
    const v = evaluateOperatorRotation(good);
    expect(v.checks.filter((c) => !c.ok)).toEqual([]);
    expect(v.passed).toBe(true);
    expect(v.checks).toHaveLength(7);
  });

  it("fails each way the drill can go wrong", () => {
    const failing = (o: Partial<typeof good>) =>
      evaluateOperatorRotation({ ...good, ...o })
        .checks.filter((c) => !c.ok)
        .map((c) => c.check);
    expect(failing({ after: before })).toEqual([
      "after: key is 1 of {new operator, recovery}",
      "after: old operator key is gone from the key",
    ]);
    expect(
      failing({ after: mirrorAccount("0.0.9000124", new KeyList([opB.publicKey, recovery.publicKey], 1)) }),
    ).toEqual(["after: same account ID, not deleted"]);
    expect(
      failing({ after: mirrorAccount(ACCOUNT, new KeyList([opB.publicKey, recovery.publicKey], 2)) }),
    ).toEqual(["after: key is 1 of {new operator, recovery}"]);
    expect(failing({ after: mirrorAccount(ACCOUNT, opB.publicKey) })).toEqual([
      "after: key is 1 of {new operator, recovery}",
    ]);
    expect(
      failing({ after: mirrorAccount(ACCOUNT, new KeyList([opB.publicKey, recovery.publicKey], 1), true) }),
    ).toEqual(["after: same account ID, not deleted"]);
    expect(failing({ oldOperatorProbe: "SUCCESS" })).toEqual([
      "old operator key can no longer sign (INVALID_SIGNATURE)",
    ]);
    expect(failing({ newOperatorProbe: "INVALID_SIGNATURE" })).toEqual(["new operator key signs (SUCCESS)"]);
    expect(failing({ rotationResult: "INVALID_SIGNATURE" })).toEqual(["rotation CryptoUpdate succeeded"]);
    expect(failing({ before: after })).toEqual(["before: key is 1 of {old operator, recovery}"]);
  });

  it("reports missing reads and unparseable JSON as failures, not exceptions", () => {
    const v = evaluateOperatorRotation({ ...keys, rotationResult: "SUCCESS" });
    expect(v.passed).toBe(false);
    expect(v.checks[0]?.detail).toBe("no before mirror read");
    const junk = evaluateOperatorRotation({ ...good, after: `{"account":"${ACCOUNT}"}` });
    expect(junk.passed).toBe(false);
  });
});
