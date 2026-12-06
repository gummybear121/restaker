/**
 * Sends a frozen, already-signed transaction to TESTNET. The client has no operator, so nothing is
 * added or re-signed: the bytes that reach the node are the ones describeTx inspected (for V7 that
 * means only the payer's signature). Tests replace this with a fake; nothing in tests reaches a network.
 */
import { Client, PrecheckStatusError, ReceiptStatusError, type Transaction } from "@hiero-ledger/sdk";
import { signatureCount } from "@restaker/hedera";

export interface SubmitOutcome {
  status: string;
  /** False when the node refused at precheck (no record will ever exist). */
  reachedConsensus: boolean;
}

export interface Chain {
  submit(tx: Transaction): Promise<SubmitOutcome>;
  /** Node account IDs the client can send to (its address book); undefined: no restriction. */
  nodeAccountIds?: () => string[];
  close(): void;
}

export function testnetChain(): Chain {
  const client = Client.forTestnet();
  return {
    async submit(tx) {
      if (!tx.isFrozen()) throw new Error("refusing to send a transaction that is not frozen");
      if (signatureCount(tx) === 0) throw new Error("refusing to send an unsigned transaction");
      try {
        const res = await tx.execute(client);
        const receipt = await res.getReceipt(client);
        return { status: receipt.status.toString(), reachedConsensus: true };
      } catch (err) {
        if (err instanceof ReceiptStatusError)
          return { status: err.status.toString(), reachedConsensus: true };
        if (err instanceof PrecheckStatusError)
          return { status: err.status.toString(), reachedConsensus: false };
        throw err;
      }
    },
    nodeAccountIds: () => Object.values(client.network).map((id) => id.toString()),
    close: () => client.close(),
  };
}
