import { PrivateKey, Transaction } from "@hiero-ledger/sdk";
import { describe, expect, it } from "vitest";
import {
  allowancePath,
  assertFeePullNetwork,
  buildFeeInvoice,
  buildSignedFeePull,
  confirmFeePull,
  FEE_PULL_MAX_FEE_TINYBAR,
  feeMemo,
  FeePullNetworkError,
  fetchCryptoAllowance,
  findFeeInvoicePayment,
  inspectFeeTransfer,
  invoicePaymentsPath,
  readCryptoAllowance,
  readFeePullRecord,
  readInvoicePayment,
  type FeePullNetwork,
  type FeePullSpec,
} from "./fee-pull.ts";
import { Mirror } from "./mirror/failover.ts";
import type { LedgerSigner } from "./tx/ledger-message.ts";
import { signatureCount } from "./tx/send.ts";

/**
 * Real mainnet reads (public mirror, 2026-12-06):
 * - GET /api/v1/accounts/0.0.9632391/allowances/crypto?spender.id=0.0.1063982: 4 HBAR granted, 3 left;
 * - GET /api/v1/transactions/0.0.1063982-1794938974-167742207: the spender's approved transfer that
 *   used the missing 1 HBAR (is_approval debit of 100,000,000 from 0.0.9632391), with NFT and custom
 *   fee side legs, so it is not a clean fee pull.
 */
const OWNER = "0.0.9632391";
const SPENDER = "0.0.1063982";
const REAL_ALLOWANCE = `{"allowances":[{"amount":300000000,"amount_granted":400000000,"owner":"0.0.9632391","spender":"0.0.1063982","timestamp":{"from":"1794689405.764975106","to":null}}],"links":{"next":null}}`;
const REAL_TX = "0.0.1063982-1794938974-167742207";
const REAL_RECORD = `{"transactions":[{"assessed_custom_fees":[{"amount":2925000,"collector_account_id":"0.0.9793066","token_id":null,"effective_payer_account_ids":["0.0.1063232"]}],"batch_key":null,"bytes":null,"charged_tx_fee":3899533,"consensus_timestamp":"1794938987.467627104","entity_id":null,"high_volume":false,"high_volume_pricing_multiplier":0,"max_fee":"1000000000","max_custom_fees":[],"memo_base64":"U2VudFggQXVjdGlvbiBTdWNjZXNzIDAuMC45Nzk1Njk2ICMyNDYgVG8gMC4wLjk2MzIzOTE=","name":"CRYPTOTRANSFER","nft_transfers":[{"is_approval":true,"receiver_account_id":"0.0.9632391","sender_account_id":"0.0.1063232","serial_number":246,"token_id":"0.0.9795696"}],"node":"0.0.37","nonce":0,"parent_consensus_timestamp":null,"result":"SUCCESS","scheduled":false,"staking_reward_transfers":[{"account":"0.0.1063232","amount":8549390}],"token_transfers":[],"transaction_hash":"5fBf1pfmqZMFN/BjO1kWzJXtTG+wyEB0yMF9MBB4ist0FBkgWDB/6ywzqCckvVmE","transaction_id":"0.0.1063982-1794938974-167742207","transfers":[{"account":"0.0.800","amount":-8549390,"is_approval":false},{"account":"0.0.802","amount":3899533,"is_approval":false},{"account":"0.0.1063232","amount":103124390,"is_approval":false},{"account":"0.0.1063982","amount":-3899533,"is_approval":false},{"account":"0.0.1223480","amount":250000,"is_approval":false},{"account":"0.0.9632391","amount":-100000000,"is_approval":true},{"account":"0.0.9793066","amount":2925000,"is_approval":false},{"account":"0.0.10489694","amount":2250000,"is_approval":false}],"valid_duration_seconds":"120","valid_start_timestamp":"1794938974.167742207"}]}`;
const ASM = "fee_assessed:0.0.9632391:2026-11";
const MEMO = feeMemo(ASM);

/**
 * The real record reduced to what our pull would leave: the side legs removed, the agent's network fee
 * kept, 1 HBAR from the owner (approved) to the agent, our memo. Options vary result, reward, receiver.
 */
function ours(
  over: { result?: string; holderReward?: bigint; feeAccount?: string; amount?: bigint } = {},
): string {
  const amount = over.amount ?? 100_000_000n;
  const reward = over.holderReward ?? 0n;
  const fee = 3_899_533n;
  const feeAccount = over.feeAccount ?? SPENDER;
  const transfers = [
    { account: "0.0.802", amount: fee, is_approval: false },
    { account: OWNER, amount: -amount + reward, is_approval: true },
    ...(feeAccount === SPENDER
      ? [{ account: SPENDER, amount: amount - fee, is_approval: false }]
      : [
          { account: SPENDER, amount: -fee, is_approval: false },
          { account: feeAccount, amount, is_approval: false },
        ]),
    ...(reward > 0n ? [{ account: "0.0.800", amount: -reward, is_approval: false }] : []),
  ];
  const doc = JSON.parse(REAL_RECORD) as { transactions: Record<string, unknown>[] };
  const r = doc.transactions[0] as Record<string, unknown>;
  r["memo_base64"] = Buffer.from(MEMO).toString("base64");
  r["nft_transfers"] = [];
  r["assessed_custom_fees"] = [];
  r["staking_reward_transfers"] = reward > 0n ? [{ account: OWNER, amount: Number(reward) }] : [];
  r["transfers"] = transfers.map((t) => ({ ...t, amount: Number(t.amount) }));
  if (over.result) r["result"] = over.result;
  return JSON.stringify(doc);
}

const memorySigner = (key: PrivateKey): LedgerSigner => ({
  publicKey: key.publicKey.toStringDer(),
  sign: async (body) => key.sign(body),
});

const spec: FeePullSpec = {
  network: "testnet",
  holder: "0.0.10928850",
  spender: "0.0.9000002",
  feeAccount: "0.0.9000002",
  amount: 24_023_745_900n,
  assessmentId: "fee_assessed:0.0.10928850:2026-11",
  submitNodeAccountId: "0.0.3",
  validStart: new Date("2026-12-01T03:00:00.000Z"),
};

/** A Mirror whose fetch answers from a map of path → body; anything else is a 404. */
function fakeMirror(bodies: Record<string, string>): { mirror: Mirror; asked: string[] } {
  const asked: string[] = [];
  const fetchFn = (async (input: string | URL | Request) => {
    const url = new URL(String(input));
    const path = url.pathname + url.search;
    asked.push(path);
    const body = bodies[path];
    return new Response(body ?? `{"_status":{"messages":[{"message":"Not found"}]}}`, {
      status: body === undefined ? 404 : 200,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;
  const mirror = new Mirror([{ name: "fake", baseUrl: "https://mirror.invalid" }], {
    fetch: fetchFn,
    retry: { sleep: async () => undefined, maxAttempts: 1 },
  });
  return { mirror, asked };
}

describe("shadow mode is forced on mainnet", () => {
  it("refuses to sign a pull for any network but testnet, at run time as well as in the type", async () => {
    expect(() => assertFeePullNetwork("mainnet")).toThrow(FeePullNetworkError);
    expect(() => assertFeePullNetwork("previewnet")).toThrow(/shadow mode/);
    expect(() => assertFeePullNetwork("testnet")).not.toThrow();
    const signer = memorySigner(PrivateKey.generateED25519());
    const sneaky = { ...spec, network: "mainnet" as unknown as FeePullNetwork };
    await expect(buildSignedFeePull(sneaky, signer)).rejects.toThrow(FeePullNetworkError);
  });
});

describe("feeMemo", () => {
  it("prefixes the assessment ID and keeps the memo within 100 bytes", () => {
    expect(feeMemo(ASM)).toBe("restaker:fee:fee_assessed:0.0.9632391:2026-11");
    // The longest assessment ID the ledger allows (64 characters) still fits.
    expect(Buffer.byteLength(feeMemo("x".repeat(64)))).toBe(77);
    expect(() => feeMemo("x".repeat(88))).toThrow(/100/);
    expect(() => feeMemo("")).toThrow(/empty/);
  });
});

describe("readCryptoAllowance (real mainnet allowance)", () => {
  it("reads remaining and granted as bigint tinybar", () => {
    expect(readCryptoAllowance(REAL_ALLOWANCE, OWNER, SPENDER)).toEqual({
      owner: OWNER,
      spender: SPENDER,
      remaining: 300_000_000n,
      granted: 400_000_000n,
      since: "1794689405.764975106",
    });
  });

  it("is undefined when the owner has no allowance to this spender", () => {
    expect(readCryptoAllowance(REAL_ALLOWANCE, OWNER, "0.0.1")).toBeUndefined();
    expect(readCryptoAllowance(`{"allowances":[],"links":{"next":null}}`, OWNER, SPENDER)).toBeUndefined();
  });

  it("reads through the mirror with the spender filter", async () => {
    const { mirror, asked } = fakeMirror({ [allowancePath(OWNER, SPENDER)]: REAL_ALLOWANCE });
    expect((await fetchCryptoAllowance(mirror, OWNER, SPENDER))?.remaining).toBe(300_000_000n);
    expect(asked).toEqual([`/api/v1/accounts/${OWNER}/allowances/crypto?spender.id=${SPENDER}&limit=1`]);
    expect(() => allowancePath("0xabc", SPENDER)).toThrow(/0\.0\.x/);
  });
});

describe("buildSignedFeePull", () => {
  it.each([
    ["Ed25519", PrivateKey.generateED25519()],
    ["ECDSA secp256k1", PrivateKey.generateECDSA()],
  ])("is an approved transfer holder → fee account, signed by the agent's %s key only", async (_, key) => {
    const signed = await buildSignedFeePull(spec, memorySigner(key));
    expect(signed.transactionId).toBe("0.0.9000002-1796094000-000000000");
    expect(signed.memo).toBe("restaker:fee:fee_assessed:0.0.10928850:2026-11");
    const v = inspectFeeTransfer(signed.bytes);
    expect(v.payer).toBe("0.0.9000002");
    expect(v.memo).toBe(signed.memo);
    expect(v.nodeAccountIds).toEqual(["0.0.3"]);
    expect(v.validDurationSeconds).toBe(120);
    expect(v.maxFeeTinybar).toBe(FEE_PULL_MAX_FEE_TINYBAR);
    expect(v.transfers).toEqual(
      expect.arrayContaining([
        { account: "0.0.10928850", amount: -24_023_745_900n, approved: true },
        { account: "0.0.9000002", amount: 24_023_745_900n, approved: false },
      ]),
    );
    expect(v.transfers).toHaveLength(2);
    expect(v.signedBy(key.publicKey.toStringDer())).toBe(true);
    expect(v.signedBy(PrivateKey.generateED25519().publicKey.toStringDer())).toBe(false);
    expect(signatureCount(Transaction.fromBytes(signed.bytes))).toBe(1);
  });

  it("sends the fee to a separate fee account when one is set", async () => {
    const signed = await buildSignedFeePull(
      { ...spec, feeAccount: "0.0.9000003" },
      memorySigner(PrivateKey.generateED25519()),
    );
    expect(inspectFeeTransfer(signed.bytes).transfers).toEqual(
      expect.arrayContaining([{ account: "0.0.9000003", amount: 24_023_745_900n, approved: false }]),
    );
  });

  it("refuses zero or negative amounts, self-pulls and non-0.0.x IDs", async () => {
    const s = memorySigner(PrivateKey.generateED25519());
    await expect(buildSignedFeePull({ ...spec, amount: 0n }, s)).rejects.toThrow(/positive/);
    await expect(buildSignedFeePull({ ...spec, amount: -5n }, s)).rejects.toThrow(/positive/);
    await expect(buildSignedFeePull({ ...spec, holder: spec.spender }, s)).rejects.toThrow(/cannot be/);
    await expect(buildSignedFeePull({ ...spec, holder: "0xabc" }, s)).rejects.toThrow(/0\.0\.x/);
  });

  it("refuses a signer whose signature does not verify", async () => {
    const key = PrivateKey.generateED25519();
    const other = PrivateKey.generateED25519();
    const lying: LedgerSigner = { publicKey: key.publicKey.toStringDer(), sign: async (b) => other.sign(b) };
    await expect(buildSignedFeePull(spec, lying)).rejects.toThrow(/does not verify/);
  });
});

describe("buildFeeInvoice (Ledger holders)", () => {
  it("is an unsigned plain transfer paid by the holder, with the same memo", () => {
    const inv = buildFeeInvoice({
      holder: spec.holder,
      feeAccount: spec.feeAccount,
      amount: 5_000_000n,
      assessmentId: spec.assessmentId,
      submitNodeAccountId: "0.0.3",
      validStart: spec.validStart,
    });
    const v = inspectFeeTransfer(inv.bytes);
    expect(v.payer).toBe(spec.holder);
    expect(v.memo).toBe(inv.memo);
    expect(v.transfers).toEqual(
      expect.arrayContaining([
        { account: spec.holder, amount: -5_000_000n, approved: false },
        { account: spec.feeAccount, amount: 5_000_000n, approved: false },
      ]),
    );
    expect(signatureCount(Transaction.fromBytes(inv.bytes))).toBe(0);
  });
});

describe("readFeePullRecord", () => {
  const expectPull = { holder: OWNER, feeAccount: SPENDER, memo: MEMO, amount: 100_000_000n };

  it("refuses the real third-party approved transfer: its memo is not ours", () => {
    expect(readFeePullRecord(REAL_RECORD, REAL_TX, expectPull)).toMatchObject({
      state: "mismatch",
      reason: expect.stringMatching(/^memo is "SentX Auction/),
    });
  });

  it("refuses the real record even with our memo: the fee account did not receive what the owner paid", () => {
    const withMemo = REAL_RECORD.replace(
      /"memo_base64":"[^"]*"/,
      `"memo_base64":"${Buffer.from(MEMO).toString("base64")}"`,
    );
    expect(readFeePullRecord(withMemo, REAL_TX, expectPull)).toMatchObject({
      state: "mismatch",
      reason: "holder paid 100000000, fee account received 0",
    });
  });

  it("confirms the amount moved and the agent's charged fee, when the agent is the fee account", () => {
    expect(readFeePullRecord(ours(), REAL_TX, expectPull)).toEqual({
      state: "confirmed",
      amount: 100_000_000n,
      chargedFee: 3_899_533n,
      consensusTimestamp: "1794938987.467627104",
    });
  });

  it("nets the staking reward the pull itself paid the holder", () => {
    const text = ours({ holderReward: 8_549_390n });
    expect(readFeePullRecord(text, REAL_TX, expectPull)).toMatchObject({
      state: "confirmed",
      amount: 100_000_000n,
    });
  });

  it("confirms a pull to a separate fee account", () => {
    const text = ours({ feeAccount: "0.0.9000003" });
    expect(readFeePullRecord(text, REAL_TX, { ...expectPull, feeAccount: "0.0.9000003" })).toMatchObject({
      state: "confirmed",
      amount: 100_000_000n,
    });
  });

  it("reports a failed pull with its charged fee, and a wrong amount as a mismatch", () => {
    expect(readFeePullRecord(ours({ result: "AMOUNT_EXCEEDS_ALLOWANCE" }), REAL_TX, expectPull)).toEqual({
      state: "failed",
      result: "AMOUNT_EXCEEDS_ALLOWANCE",
      chargedFee: 3_899_533n,
      consensusTimestamp: "1794938987.467627104",
    });
    expect(readFeePullRecord(ours({ amount: 99_000_000n }), REAL_TX, expectPull)).toMatchObject({
      state: "mismatch",
      reason: "moved 99000000, the pull was for 100000000",
    });
  });

  it("is not-found for another ID, and on a 404 through the mirror", async () => {
    expect(readFeePullRecord(ours(), "0.0.1-1-000000001", expectPull)).toEqual({ state: "not-found" });
    const { mirror } = fakeMirror({ [`/api/v1/transactions/${REAL_TX}`]: ours() });
    expect(await confirmFeePull(mirror, REAL_TX, expectPull)).toMatchObject({ state: "confirmed" });
    expect(await confirmFeePull(mirror, "0.0.1063982-1794938974-000000001", expectPull)).toEqual({
      state: "not-found",
    });
  });
});

describe("readInvoicePayment", () => {
  const HOLDER = "0.0.1063982"; // the real record's payer stands in for a Ledger holder paying an invoice
  const FEE = "0.0.9632391";
  const memo = feeMemo("fee_assessed:0.0.1063982:2026-11");

  /** The real record turned into a plain payment of 1 HBAR holder → fee account with the invoice memo. */
  const paid = (m = memo) => {
    const doc = JSON.parse(REAL_RECORD) as { transactions: Record<string, unknown>[] };
    const r = doc.transactions[0] as Record<string, unknown>;
    r["memo_base64"] = Buffer.from(m).toString("base64");
    r["staking_reward_transfers"] = [];
    r["transfers"] = [
      { account: "0.0.802", amount: 3_899_533, is_approval: false },
      { account: HOLDER, amount: -103_899_533, is_approval: false },
      { account: FEE, amount: 100_000_000, is_approval: false },
    ];
    return JSON.stringify(doc);
  };

  it("finds the holder's payment by memo and nets the network fee the holder paid", () => {
    expect(readInvoicePayment([paid()], { holder: HOLDER, feeAccount: FEE, memo })).toEqual({
      txId: REAL_TX,
      amount: 100_000_000n,
      consensusTimestamp: "1794938987.467627104",
    });
    expect(readInvoicePayment([paid("other")], { holder: HOLDER, feeAccount: FEE, memo })).toBeUndefined();
    expect(readInvoicePayment([REAL_RECORD], { holder: HOLDER, feeAccount: FEE, memo })).toBeUndefined();
  });

  it("walks the holder's transfers from the given time", async () => {
    const { mirror, asked } = fakeMirror({ [invoicePaymentsPath(HOLDER, 1796083200)]: paid() });
    const p = await findFeeInvoicePayment(mirror, { holder: HOLDER, feeAccount: FEE, memo }, 1796083200);
    expect(p?.amount).toBe(100_000_000n);
    expect(asked[0]).toContain("transactiontype=CRYPTOTRANSFER&result=success&timestamp=gte:1796083200");
  });
});
