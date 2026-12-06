import {
  HederaAdapter,
  HederaChainDefinition,
  HederaProvider,
  hederaNamespace,
} from "@hashgraph/hedera-wallet-connect";
import { createAppKit } from "@reown/appkit";
import type { PreparedStakeMove, StakeNetwork } from "@restaker/core";

/**
 * Reown AppKit with the native Hedera adapter, as in the hedera-wallet-connect 2.1.3 README (V1 setup).
 * Loaded only in the browser, on demand, and only when NEXT_PUBLIC_REOWN_PROJECT_ID is set.
 */
export interface Wallet {
  open(): Promise<void>;
  /** The connected account as 0.0.x, or null. */
  account(): string | null;
  onAccount(listener: (account: string | null) => void): void;
  /** hedera_signAndExecuteTransaction with the verified bytes. Returns the transaction ID. */
  signAndExecute(move: PreparedStakeMove): Promise<string>;
  /**
   * hedera_signMessage: the wallet signs the text as '\x19Hedera Signed Message:\n' + length + text and
   * returns a base64 SignatureMap (what POST /v1/auth/verify checks). Only for the connected account.
   */
  signMessage(accountId: string, message: string): Promise<string>;
}

let wallet: Promise<Wallet> | undefined;

export function getWallet(projectId: string, network: StakeNetwork): Promise<Wallet> {
  wallet ??= init(projectId, network);
  return wallet;
}

async function init(projectId: string, network: StakeNetwork): Promise<Wallet> {
  const chain =
    network === "mainnet" ? HederaChainDefinition.Native.Mainnet : HederaChainDefinition.Native.Testnet;
  const metadata = {
    name: "Restaker",
    description: "Holder-signed Hedera staking-node moves",
    url: window.location.origin,
    icons: [],
  };
  const adapter = new HederaAdapter({ projectId, networks: [chain], namespace: hederaNamespace });
  const provider = await HederaProvider.init({ projectId, metadata });
  // The library's types disagree with AppKit's under exactOptionalPropertyTypes (the README suppresses
  // the same error); the runtime objects are what AppKit expects.
  type AppKitOptions = Parameters<typeof createAppKit>[0];
  const appKit = createAppKit({
    adapters: [adapter as unknown as NonNullable<AppKitOptions["adapters"]>[number]],
    universalProvider: provider as unknown as NonNullable<AppKitOptions["universalProvider"]>,
    projectId,
    metadata,
    networks: [chain],
  });

  let current: string | null = null;
  const listeners = new Set<(a: string | null) => void>();
  appKit.subscribeAccount((state) => {
    // CAIP-10 for the hedera namespace: hedera:<network>:<shard.realm.num>. Keep the account part.
    const address = state?.address ?? null;
    current = address ? (address.split(":").pop() ?? null) : null;
    for (const l of listeners) l(current);
  });

  return {
    async open() {
      await appKit.open();
    },
    account: () => current,
    onAccount: (l) => void listeners.add(l),
    async signAndExecute(move) {
      if (current !== move.params.holder) throw new Error(`connected account ${current} is not the holder`);
      const res = await provider.hedera_signAndExecuteTransaction({
        signerAccountId: `hedera:${move.network}:${move.params.holder}`,
        transactionList: move.bytes,
      });
      return res.transactionId;
    },
    async signMessage(accountId, message) {
      if (current !== accountId) throw new Error(`connected account ${current} is not ${accountId}`);
      const res = await provider.hedera_signMessage({
        signerAccountId: `hedera:${network}:${accountId}`,
        message,
      });
      return res.signatureMap;
    },
  };
}
