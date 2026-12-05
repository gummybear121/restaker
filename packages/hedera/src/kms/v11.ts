import {
  AccountCreateTransaction,
  AccountId,
  Client,
  Hbar,
  PrivateKey,
  PublicKey,
  StatusError,
  TopicCreateTransaction,
  TopicMessageSubmitTransaction,
  TransferTransaction,
  type TransactionResponse,
} from "@hiero-ledger/sdk";
import { mirrorTransactionId } from "../tx/ledger-message.ts";
import { kmsSigner, tutorialRecipeSigner, type KmsLike } from "./kms-signer.ts";

/**
 * Gating test V11 (build plan Section 5, Phase 1): are KMS signatures accepted by Hedera?
 *   (a) Ed25519 and (b) ECDSA: verify a signature over fixed bytes with the SDK's PublicKey.verify,
 *       then, on testnet, create an account whose key is the KMS key and use it as the operator
 *       (setOperatorWith) for a CryptoTransfer, a TopicCreate and a ConsensusSubmitMessage.
 *   (c) Negative control: the tutorial recipe (RAW + SHA-256, DER unchanged) must be rejected,
 *       locally and by the network.
 * Testnet only. The funder is a testnet portal account; its key is a testnet key and holds no value.
 */
export interface V11Options {
  kms: KmsLike;
  ed25519KeyId?: string;
  ecdsaKeyId?: string;
  funderAccountId: string;
  /** DER-encoded testnet private key of the funder (from the Hedera portal). */
  funderKeyDer: string;
  /** HBAR given to each test account; default 5 (testnet faucet HBAR). */
  initialHbar?: number;
  network?: "testnet";
  now?: () => Date;
}

export interface V11Step {
  step: string;
  ok: boolean;
  /** Expected outcome, so a negative control reads as a pass when it fails. */
  expected: "success" | "rejected";
  tx?: string;
  status?: string;
  detail?: string;
}

export interface V11Result {
  ranAt: string;
  network: string;
  keys: { kind: string; keyId: string; publicKey: string; account?: string }[];
  steps: V11Step[];
  passed: { ed25519: boolean | null; ecdsa: boolean | null; negativeControl: boolean | null };
}

export const V11_FIXED_BYTES = Buffer.from("restaker V11 fixed bytes 2026-12-05", "utf8");

async function receipt(client: Client, res: TransactionResponse) {
  const r = await res.getReceipt(client);
  return {
    tx: mirrorTransactionId(res.transactionId),
    status: r.status.toString(),
    accountId: r.accountId?.toString(),
    topicId: r.topicId?.toString(),
  };
}

export async function runV11(opts: V11Options): Promise<V11Result> {
  const now = opts.now ?? (() => new Date());
  const result: V11Result = {
    ranAt: now().toISOString(),
    network: "testnet",
    keys: [],
    steps: [],
    passed: { ed25519: null, ecdsa: null, negativeControl: null },
  };
  if (!opts.ed25519KeyId && !opts.ecdsaKeyId) throw new Error("give at least one KMS key ID");
  const funderId = AccountId.fromString(opts.funderAccountId);
  const funder = Client.forTestnet().setOperator(funderId, PrivateKey.fromStringDer(opts.funderKeyDer));

  const record = (s: V11Step) => {
    result.steps.push(s);
    return s.ok;
  };
  /** A transaction that must reach consensus with SUCCESS. */
  const landed = (step: string, r: { tx: string; status: string }) =>
    record({ step, expected: "success", ok: r.status === "SUCCESS", tx: r.tx, status: r.status });

  /** Runs one recipe end to end; returns true if every step behaved as expected. */
  async function recipe(kind: "ed25519" | "ecdsa", keyId: string): Promise<boolean> {
    const signer = await kmsSigner(opts.kms, keyId);
    const publicKey = PublicKey.fromString(signer.publicKey);
    const entry: V11Result["keys"][number] = { kind: signer.kind, keyId, publicKey: signer.publicKey };
    result.keys.push(entry);
    let ok = record({
      step: `${kind}: local verify of fixed bytes`,
      expected: "success",
      ok: publicKey.verify(V11_FIXED_BYTES, await signer.sign(V11_FIXED_BYTES)),
    });

    const created = await receipt(
      funder,
      await new AccountCreateTransaction()
        .setKeyWithoutAlias(publicKey)
        .setInitialBalance(new Hbar(opts.initialHbar ?? 5))
        .setAccountMemo("restaker V11 test account")
        .execute(funder),
    );
    const account = created.accountId;
    if (!account) throw new Error("account create returned no account ID");
    entry.account = account.toString();
    ok = landed(`${kind}: create test account ${entry.account} (funder pays)`, created) && ok;

    const client = Client.forTestnet().setOperatorWith(account, publicKey, signer.sign);
    try {
      const steps: [string, () => Promise<TransactionResponse>][] = [
        [
          "CryptoTransfer signed by KMS",
          () =>
            new TransferTransaction()
              .addHbarTransfer(account, Hbar.fromTinybars(-1))
              .addHbarTransfer(funderId, Hbar.fromTinybars(1))
              .execute(client),
        ],
        [
          "TopicCreate signed by KMS (submit key = KMS key, no admin key)",
          () =>
            new TopicCreateTransaction()
              .setSubmitKey(publicKey)
              .setTopicMemo("restaker:v11:test")
              .execute(client),
        ],
      ];
      let topicId: string | undefined;
      for (const [name, run] of steps) {
        const r = await receipt(client, await run());
        if (r.topicId) topicId = r.topicId;
        ok = landed(`${kind}: ${name}`, r) && ok;
      }
      if (!topicId) throw new Error("topic create returned no topic ID");
      const sub = await receipt(
        client,
        await new TopicMessageSubmitTransaction()
          .setTopicId(topicId)
          .setMessage(`V11 ${kind}`)
          .execute(client),
      );
      ok = landed(`${kind}: ConsensusSubmitMessage signed by KMS (topic ${topicId})`, sub) && ok;
    } finally {
      client.close();
    }
    return ok;
  }

  try {
    if (opts.ed25519KeyId) result.passed.ed25519 = await recipe("ed25519", opts.ed25519KeyId);
    if (opts.ecdsaKeyId) {
      result.passed.ecdsa = await recipe("ecdsa", opts.ecdsaKeyId);
      result.passed.negativeControl = await negativeControl(opts.ecdsaKeyId);
    }
  } finally {
    funder.close();
  }
  return result;

  async function negativeControl(keyId: string): Promise<boolean> {
    const bad = await tutorialRecipeSigner(opts.kms, keyId);
    const publicKey = PublicKey.fromString(bad.publicKey);
    let ok = record({
      step: "negative control: tutorial recipe, local verify",
      expected: "rejected",
      ok: !publicKey.verify(V11_FIXED_BYTES, await bad.sign(V11_FIXED_BYTES)),
    });
    const account = result.keys.find((k) => k.keyId === keyId)?.account;
    if (!account) return false;
    const client = Client.forTestnet().setOperatorWith(account, publicKey, bad.sign);
    try {
      const res = await new TransferTransaction()
        .addHbarTransfer(account, Hbar.fromTinybars(-1))
        .addHbarTransfer(funderId, Hbar.fromTinybars(1))
        .execute(client);
      const r = await receipt(client, res);
      ok =
        record({
          step: "negative control: tutorial recipe on testnet",
          expected: "rejected",
          ok: false,
          tx: r.tx,
          status: r.status,
        }) && ok;
    } catch (err) {
      const status = err instanceof StatusError ? err.status.toString() : undefined;
      ok =
        record({
          step: "negative control: tutorial recipe on testnet",
          expected: "rejected",
          ok: status === "INVALID_SIGNATURE",
          ...(status ? { status } : { detail: String(err) }),
        }) && ok;
    } finally {
      client.close();
    }
    return ok;
  }
}
