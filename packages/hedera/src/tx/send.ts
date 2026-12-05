import { Client, Transaction } from "@hiero-ledger/sdk";

/**
 * Sends already-signed transaction bytes to the network. The client has no operator: nothing is
 * added or re-signed, so the bytes that reach the node are the ones the outbox recorded. Returns once
 * the node accepts the transaction at precheck; consensus is confirmed later on the mirror.
 */
export interface SignedSender {
  send(bytes: Uint8Array): Promise<void>;
  close(): void;
}

/** Number of signatures across every node's signed copy of the transaction. */
export function signatureCount(tx: Transaction): number {
  let n = 0;
  for (const byNode of tx.getSignatures().values()) for (const pairs of byNode.values()) n += pairs.size;
  return n;
}

export function sdkSender(network: "mainnet" | "testnet"): SignedSender {
  const client = network === "mainnet" ? Client.forMainnet() : Client.forTestnet();
  return {
    async send(bytes) {
      const tx = Transaction.fromBytes(bytes);
      if (!tx.isFrozen()) throw new Error("refusing to send bytes that are not frozen and signed");
      if (signatureCount(tx) === 0) throw new Error("refusing to send unsigned bytes");
      await tx.execute(client);
    },
    close: () => client.close(),
  };
}
