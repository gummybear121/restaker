import { PrivateKey, Transaction } from "@hiero-ledger/sdk";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startReplayServer, type ReplayServer } from "../test/replay-server.ts";
import { Mirror } from "./mirror/failover.ts";
import {
  buildSignedPayoutTrigger,
  confirmPayoutTrigger,
  inspectPayoutTrigger,
  PAYOUT_TRIGGER_MAX_FEE_TINYBAR,
  PAYOUT_TRIGGER_MEMO,
  payoutTriggerTransfers,
  readPayoutTriggerRecord,
  type PayoutTriggerSpec,
} from "./payout-trigger.ts";
import { signatureCount } from "./tx/send.ts";
import type { LedgerSigner } from "./tx/ledger-message.ts";

/**
 * Real mainnet record (GET /api/v1/transactions?timestamp=1796468527.026255104, read 2026-12-06): the
 * daily 20 HBAR inbound transfer from 0.0.9203808 to 0.0.10928850 that paid its staking reward.
 */
const REAL_TX = "0.0.9203808-1796468523-418955964";
const REAL_X = "0.0.10928850";
const REAL_RECORD = `{"transactions":[{"batch_key":null,"bytes":null,"charged_tx_fee":224131,"consensus_timestamp":"1796468527.026255104","entity_id":null,"high_volume":false,"high_volume_pricing_multiplier":0,"max_fee":"1919999","max_custom_fees":[],"memo_base64":"","name":"CRYPTOTRANSFER","nft_transfers":[],"node":"0.0.4","nonce":0,"parent_consensus_timestamp":null,"result":"SUCCESS","scheduled":false,"staking_reward_transfers":[{"account":"0.0.10928850","amount":1898356184305}],"token_transfers":[],"transaction_hash":"j/YY1Qr9BiMjfNBND0Nar/9UgQwLmVKkhYj1s7sZcIy1xGO9cFLaf+poGYVC8co4","transaction_id":"0.0.9203808-1796468523-418955964","transfers":[{"account":"0.0.800","amount":-1898356184305,"is_approval":false},{"account":"0.0.802","amount":224131,"is_approval":false},{"account":"0.0.9203808","amount":-2000224131,"is_approval":false},{"account":"0.0.10928850","amount":1900356184305,"is_approval":false}],"valid_duration_seconds":"180","valid_start_timestamp":"1796468523.418955964"}],"links":{"next":null}}`;

/** The same record as if it carried our memo, optionally with another result. */
function ours(over: { result?: string; rewards?: string } = {}): string {
  const memo = Buffer.from(PAYOUT_TRIGGER_MEMO).toString("base64");
  let text = REAL_RECORD.replace('"memo_base64":""', `"memo_base64":"${memo}"`);
  if (over.result) text = text.replace('"result":"SUCCESS"', `"result":"${over.result}"`);
  if (over.rewards !== undefined)
    text = text.replace(
      '"staking_reward_transfers":[{"account":"0.0.10928850","amount":1898356184305}]',
      `"staking_reward_transfers":${over.rewards}`,
    );
  return text;
}

const memorySigner = (key: PrivateKey): LedgerSigner => ({
  publicKey: key.publicKey.toStringDer(),
  sign: async (body) => key.sign(body),
});

const spec: PayoutTriggerSpec = {
  account: "0.0.10928850",
  payer: "0.0.9000002",
  submitNodeAccountId: "0.0.3",
  validStart: new Date("2026-12-06T12:00:00.000Z"),
};

describe("payoutTriggerTransfers (the three V7 methods)", () => {
  it("builds each transfer list with the agent as the only possible debit", () => {
    expect(payoutTriggerTransfers("zero-value-pair", "0.0.10", "0.0.20")).toEqual([
      { account: "0.0.10", amount: 0n },
      { account: "0.0.20", amount: 0n },
    ]);
    expect(payoutTriggerTransfers("zero-value-single", "0.0.10", "0.0.20")).toEqual([
      { account: "0.0.10", amount: 0n },
    ]);
    expect(payoutTriggerTransfers("one-tinybar", "0.0.10", "0.0.20")).toEqual([
      { account: "0.0.20", amount: -1n },
      { account: "0.0.10", amount: 1n },
    ]);
  });

  it("refuses the agent's own account and non-0.0.x IDs", () => {
    expect(() => payoutTriggerTransfers("one-tinybar", "0.0.20", "0.0.20")).toThrow(/own payout/);
    expect(() => payoutTriggerTransfers("one-tinybar", "0xabc", "0.0.20")).toThrow(/0\.0\.x/);
  });
});

describe("buildSignedPayoutTrigger", () => {
  it.each([
    ["Ed25519", PrivateKey.generateED25519()],
    ["ECDSA secp256k1", PrivateKey.generateECDSA()],
  ])("defaults to the 1-tinybar fallback, signed by an external %s signer only", async (_, key) => {
    const signed = await buildSignedPayoutTrigger(spec, memorySigner(key));
    expect(signed.method).toBe("one-tinybar");
    expect(signed.transactionId).toBe("0.0.9000002-1796558400-000000000");
    const v = inspectPayoutTrigger(signed.bytes);
    expect(v).toMatchObject({
      payer: "0.0.9000002",
      memo: "restaker:payout:v1",
      nodeAccountIds: ["0.0.3"],
      maxFeeTinybar: PAYOUT_TRIGGER_MAX_FEE_TINYBAR,
      validDurationSeconds: 120,
    });
    expect(v.transfers).toEqual(
      expect.arrayContaining([
        { account: "0.0.9000002", amount: -1n },
        { account: "0.0.10928850", amount: 1n },
      ]),
    );
    expect(v.transfers).toHaveLength(2);
    expect(v.signedBy(key.publicKey.toStringDer())).toBe(true);
    expect(signatureCount(Transaction.fromBytes(signed.bytes))).toBe(1);
  });

  it.each([
    ["zero-value-pair", 2],
    ["zero-value-single", 1],
  ] as const)("keeps the 0-value entries of %s on the wire", async (method, n) => {
    const key = PrivateKey.generateED25519();
    const signed = await buildSignedPayoutTrigger({ ...spec, method }, memorySigner(key));
    const v = inspectPayoutTrigger(signed.bytes);
    expect(v.transfers).toHaveLength(n);
    expect(v.transfers.every((t) => t.amount === 0n)).toBe(true);
    expect(v.transfers.map((t) => t.account)).toContain("0.0.10928850");
    expect(signatureCount(Transaction.fromBytes(signed.bytes))).toBe(1);
  });

  it("refuses a signer whose signature does not match its public key", async () => {
    const other = PrivateKey.generateED25519();
    const liar: LedgerSigner = {
      publicKey: PrivateKey.generateED25519().publicKey.toStringDer(),
      sign: async (b) => other.sign(b),
    };
    await expect(buildSignedPayoutTrigger(spec, liar)).rejects.toThrow(/does not verify/);
  });

  it("refuses a malformed submit node", async () => {
    const signer = memorySigner(PrivateKey.generateED25519());
    await expect(buildSignedPayoutTrigger({ ...spec, submitNodeAccountId: "node3" }, signer)).rejects.toThrow(
      /0\.0\.x/,
    );
  });
});

describe("readPayoutTriggerRecord on a real mainnet record", () => {
  it("reads the staking reward paid to the target and the charged fee", () => {
    expect(readPayoutTriggerRecord(REAL_RECORD, REAL_TX, REAL_X, { memo: null })).toEqual({
      state: "confirmed",
      rewardPaid: 1_898_356_184_305n,
      chargedFee: 224_131n,
      consensusTimestamp: "1796468527.026255104",
    });
  });

  it("reports 0 paid for an account that is not in staking_reward_transfers", () => {
    const r = readPayoutTriggerRecord(REAL_RECORD, REAL_TX, "0.0.9203808", { memo: null });
    expect(r).toMatchObject({ state: "confirmed", rewardPaid: 0n });
  });

  it("refuses a record without our memo unless the check is skipped", () => {
    expect(readPayoutTriggerRecord(REAL_RECORD, REAL_TX, REAL_X)).toEqual({
      state: "mismatch",
      reason: 'memo is "", expected "restaker:payout:v1"',
    });
    expect(readPayoutTriggerRecord(ours(), REAL_TX, REAL_X).state).toBe("confirmed");
  });

  it("reports a failed trigger with its fee and nothing paid", () => {
    const text = ours({ result: "INSUFFICIENT_PAYER_BALANCE", rewards: "[]" });
    expect(readPayoutTriggerRecord(text, REAL_TX, REAL_X)).toEqual({
      state: "failed",
      result: "INSUFFICIENT_PAYER_BALANCE",
      chargedFee: 224_131n,
      consensusTimestamp: "1796468527.026255104",
    });
  });

  it("refuses a record of another transaction type", () => {
    const text = ours().replace('"name":"CRYPTOTRANSFER"', '"name":"CRYPTOUPDATEACCOUNT"');
    expect(readPayoutTriggerRecord(text, REAL_TX, REAL_X)).toEqual({
      state: "mismatch",
      reason: "transaction is CRYPTOUPDATEACCOUNT",
    });
  });

  it("returns not-found when no parent record has the ID", () => {
    expect(readPayoutTriggerRecord('{"transactions":[]}', REAL_TX, REAL_X)).toEqual({ state: "not-found" });
    expect(readPayoutTriggerRecord(ours(), "0.0.9203808-1796468523-418955965", REAL_X)).toEqual({
      state: "not-found",
    });
  });
});

describe("confirmPayoutTrigger through the mirror", () => {
  let server: ReplayServer;
  beforeAll(async () => {
    server = await startReplayServer(new Map([[`/api/v1/transactions/${REAL_TX}`, ours()]]));
  });
  afterAll(() => server.close());
  const mirror = () =>
    new Mirror([{ name: "replay", baseUrl: server.baseUrl }], { retry: { sleep: async () => undefined } });

  it("confirms a trigger the mirror knows", async () => {
    expect(await confirmPayoutTrigger(mirror(), REAL_TX, REAL_X)).toMatchObject({
      state: "confirmed",
      rewardPaid: 1_898_356_184_305n,
      chargedFee: 224_131n,
    });
  });

  it("returns not-found while the mirror answers 404", async () => {
    expect(await confirmPayoutTrigger(mirror(), "0.0.9203808-1796468523-418955965", REAL_X)).toEqual({
      state: "not-found",
    });
  });
});
