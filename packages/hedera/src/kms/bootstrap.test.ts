import type { PublicKey } from "@hiero-ledger/sdk";
import { KeyList, PrivateKey } from "@hiero-ledger/sdk";
import { describe, expect, it } from "vitest";
import { agentKeyListTx, ledgerTopicCreateTx } from "./bootstrap.ts";

describe("ledgerTopicCreateTx", () => {
  it("sets only the submit key and the plan memo: no admin key", () => {
    const submit = PrivateKey.generateED25519().publicKey;
    const tx = ledgerTopicCreateTx(submit.toStringDer());
    expect(tx.getAdminKey()).toBeNull();
    expect((tx.getSubmitKey() as PublicKey).toStringDer()).toBe(submit.toStringDer());
    expect(tx.getTopicMemo()).toBe("restaker:ledger:v1");
    expect(tx.getFeeScheduleKey()).toBeNull();
    expect(tx.getCustomFees()).toEqual([]);
  });
});

describe("agentKeyListTx", () => {
  it("sets a 1-of-2 KeyList of the KMS operator and the recovery key", () => {
    const operator = PrivateKey.generateED25519().publicKey;
    const recovery = PrivateKey.generateED25519().publicKey;
    const tx = agentKeyListTx("0.0.9000002", operator.toStringDer(), recovery.toStringDer());
    const key = tx.key as KeyList;
    expect(key).toBeInstanceOf(KeyList);
    expect(key.threshold).toBe(1);
    expect(key.toArray().map((k) => (k as PublicKey).toStringDer())).toEqual([
      operator.toStringDer(),
      recovery.toStringDer(),
    ]);
    expect(tx.accountId?.toString()).toBe("0.0.9000002");
    expect(tx.stakedNodeId).toBeNull();
    expect(tx.accountMemo).toBeNull();
  });

  it("refuses a recovery key equal to the operator key", () => {
    const k = PrivateKey.generateED25519().publicKey.toStringDer();
    expect(() => agentKeyListTx("0.0.9000002", k, k)).toThrow(/must differ/);
  });
});
