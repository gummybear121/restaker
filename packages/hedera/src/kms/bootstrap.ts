import {
  AccountId,
  AccountUpdateTransaction,
  Client,
  KeyList,
  PublicKey,
  TopicCreateTransaction,
  type Transaction,
} from "@hiero-ledger/sdk";
import { LEDGER_TOPIC_MEMO } from "../ledger-topic.ts";
import { mirrorTransactionId, type LedgerSigner } from "../tx/ledger-message.ts";

/**
 * One-time agent bootstrap after V11 (build plan tasks C2 and F1). Both transactions are paid and
 * signed by the agent account through its KMS operator key; no other private key is involved.
 *
 *  - The ledger topic: submit key = the KMS ledger key, **no admin key** (so nobody, including us,
 *    can change or delete it), memo `restaker:ledger:v1`.
 *  - The agent key: KeyList threshold 1 of {KMS operator key, offline recovery key}, so the operator
 *    key can later be rotated with the recovery key without losing the account ID. The KMS key is in
 *    the new list, so its one signature satisfies both the old key and the new one.
 */
export interface AgentSpec {
  network: "mainnet" | "testnet";
  accountId: string;
  /** The KMS operator key (kmsSigner). */
  operator: LedgerSigner;
}

export function ledgerTopicCreateTx(
  submitKeyDer: string,
  memo: string = LEDGER_TOPIC_MEMO,
): TopicCreateTransaction {
  return new TopicCreateTransaction().setSubmitKey(PublicKey.fromString(submitKeyDer)).setTopicMemo(memo);
}

export function agentKeyListTx(
  accountId: string,
  operatorKeyDer: string,
  recoveryKeyDer: string,
): AccountUpdateTransaction {
  const operator = PublicKey.fromString(operatorKeyDer);
  const recovery = PublicKey.fromString(recoveryKeyDer);
  if (operator.toStringDer() === recovery.toStringDer())
    throw new Error("the recovery key must differ from the operator key");
  return new AccountUpdateTransaction()
    .setAccountId(AccountId.fromString(accountId))
    .setKey(new KeyList([operator, recovery], 1));
}

function agentClient(spec: AgentSpec): Client {
  const client = spec.network === "mainnet" ? Client.forMainnet() : Client.forTestnet();
  return client.setOperatorWith(
    spec.accountId,
    PublicKey.fromString(spec.operator.publicKey),
    spec.operator.sign,
  );
}

export interface Executed {
  tx: string;
  status: string;
  topicId?: string;
}

async function execute(spec: AgentSpec, tx: Transaction): Promise<Executed> {
  const client = agentClient(spec);
  try {
    const res = await tx.execute(client);
    const r = await res.getReceipt(client);
    return {
      tx: mirrorTransactionId(res.transactionId),
      status: r.status.toString(),
      ...(r.topicId ? { topicId: r.topicId.toString() } : {}),
    };
  } finally {
    client.close();
  }
}

export const createLedgerTopic = (spec: AgentSpec, submitKeyDer: string) =>
  execute(spec, ledgerTopicCreateTx(submitKeyDer));

export const setAgentKeyList = (spec: AgentSpec, recoveryKeyDer: string) =>
  execute(spec, agentKeyListTx(spec.accountId, spec.operator.publicKey, recoveryKeyDer));
