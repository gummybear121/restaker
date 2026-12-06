import type { ExtensionData } from "@hashgraph/hedera-wallet-connect";
import {
  extensionConnect,
  extensionOpen,
  findExtensions,
  HederaAdapter,
  HederaChainDefinition,
  HederaJsonRpcMethod,
  HederaProvider,
  HederaSessionEvent,
  hederaNamespace,
} from "@hashgraph/hedera-wallet-connect";
import { createAppKit } from "@reown/appkit";
import type { PreparedStakeMove, StakeNetwork } from "@restaker/core";
import { forgetWallet, rememberedWallet, rememberWallet } from "./wallet-memory.ts";

/**
 * Reown AppKit with the native Hedera adapter, as in the hedera-wallet-connect 2.1.3 README (V1 setup).
 * Loaded only in the browser, on demand, and only when NEXT_PUBLIC_REOWN_PROJECT_ID is set.
 *
 * AppKit's "Browser" tab cannot see Hedera wallet extensions (HashPack, Kabila): they answer the
 * library's own postMessage handshake (hedera-extension-query), not an injected provider. So `open()`
 * first asks for such an extension and, when one answers, pairs with it directly over WalletConnect
 * (the same session the modal would create); otherwise it opens the AppKit modal (QR code, mobile).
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

/** How long the relay gets to hand out a pairing URI, and the holder to approve in the extension. */
const RELAY_TIMEOUT_MS = 12_000;
const APPROVAL_TIMEOUT_MS = 120_000;

export function getWallet(projectId: string, network: StakeNetwork): Promise<Wallet> {
  wallet ??= init(projectId, network);
  return wallet;
}

async function init(projectId: string, network: StakeNetwork): Promise<Wallet> {
  const chain =
    network === "mainnet" ? HederaChainDefinition.Native.Mainnet : HederaChainDefinition.Native.Testnet;
  // What the wallet shows in its connection prompt. The name can be overridden per deployment.
  const metadata = {
    name: process.env["NEXT_PUBLIC_WALLET_APP_NAME"]?.trim() || "Restaker",
    description: "Holder-signed Hedera staking-node moves",
    url: window.location.origin,
    icons: [`${window.location.origin}/icon.svg`],
  };
  const adapter = new HederaAdapter({ projectId, networks: [chain], namespace: hederaNamespace });
  // The Hedera namespace this site asks wallets for. Given at init too, so a session restored from
  // storage after a reload gets its signing provider (HederaProvider builds it from these namespaces);
  // without it, requests fail with "nativeProvider not initialized".
  const namespaces = {
    [hederaNamespace]: {
      methods: Object.values(HederaJsonRpcMethod),
      chains: [chain.caipNetworkId],
      events: Object.values(HederaSessionEvent),
    },
  };
  // HederaProvider.init reads optionalNamespaces at run time; UniversalProviderOpts does not declare it.
  const providerOpts: Parameters<typeof HederaProvider.init>[0] & { optionalNamespaces: typeof namespaces } =
    {
      projectId,
      metadata,
      optionalNamespaces: namespaces,
    };
  const provider = await HederaProvider.init(providerOpts);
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

  /** The session's account on this network (CAIP-10 hedera:<network>:0.0.x), or null. */
  const sessionAccount = (): string | null => {
    const accounts: string[] = provider.session?.namespaces[hederaNamespace]?.accounts ?? [];
    const own = accounts.find((a) => a.startsWith(`hedera:${network}:`));
    return own?.split(":").pop() ?? null;
  };

  // A session restored from WalletConnect's storage (the holder connected before this page loaded).
  let current: string | null = sessionAccount();
  const listeners = new Set<(a: string | null) => void>();
  /** The extension the current session was paired with; its popup is opened before each request. */
  let extensionId: string | null = current ? rememberedWallet() || null : null;
  if (!current) forgetWallet();
  appKit.subscribeAccount((state) => {
    // CAIP-10 for the hedera namespace: hedera:<network>:<shard.realm.num>. Keep the account part.
    const address = state?.address ?? null;
    // AppKit does not know a session paired with an extension; its "no account" must not clear it.
    if (!address && provider.session) return;
    current = address ? (address.split(":").pop() ?? null) : null;
    if (current) rememberWallet(extensionId);
    for (const l of listeners) l(current);
  });

  // Hedera extensions found by the handshake; the query goes out about 200 ms after this call.
  const extensions = new Map<string, ExtensionData>();
  findExtensions((meta, inIframe) => {
    if (meta.available !== false) extensions.set(meta.id, { ...meta, availableInIframe: inIframe });
  });

  const setAccount = (account: string | null) => {
    current = account;
    for (const l of listeners) l(current);
  };
  provider.on("session_delete", () => {
    extensionId = null;
    forgetWallet();
    setAccount(null);
  });

  async function firstExtension(waitMs: number): Promise<ExtensionData | undefined> {
    const until = Date.now() + waitMs;
    while (extensions.size === 0 && Date.now() < until) await new Promise((r) => setTimeout(r, 100));
    return extensions.values().next().value;
  }

  async function connectExtension(ext: ExtensionData): Promise<void> {
    let paired = false;
    const onUri = (uri: string) => {
      paired = true;
      extensionConnect(ext.id, ext.availableInIframe, uri);
    };
    provider.on("display_uri", onUri);
    const timers: ReturnType<typeof setTimeout>[] = [];
    // Without these the button would wait forever: the relay may never hand out a pairing URI (most
    // often the site's origin is not in the Reown project's allowed domains), or the wallet never answers.
    const timeout = new Promise<never>((_, reject) => {
      timers.push(
        setTimeout(() => {
          if (!paired)
            reject(
              new Error(
                `the WalletConnect relay did not start a pairing. Check that ${window.location.origin} is in the Reown project's allowed domains, then reload and try again.`,
              ),
            );
        }, RELAY_TIMEOUT_MS),
        setTimeout(
          () => reject(new Error(`${ext.name ?? "the wallet"} did not answer. Unlock it, then try again.`)),
          APPROVAL_TIMEOUT_MS,
        ),
      );
    });
    try {
      await Promise.race([provider.connect({ optionalNamespaces: namespaces }), timeout]);
    } finally {
      for (const t of timers) clearTimeout(t);
      provider.removeListener("display_uri", onUri);
    }
    extensionId = ext.availableInIframe ? null : ext.id;
    const account = sessionAccount();
    if (account) rememberWallet(extensionId);
    setAccount(account);
  }

  /** Brings the extension's popup forward so the holder sees the request. */
  const surface = () => {
    if (extensionId) extensionOpen(extensionId);
  };

  return {
    async open() {
      const ext = await firstExtension(800);
      if (ext) await connectExtension(ext);
      else await appKit.open();
    },
    account: () => current,
    onAccount: (l) => void listeners.add(l),
    async signAndExecute(move) {
      if (current !== move.params.holder) throw new Error(`connected account ${current} is not the holder`);
      surface();
      const res = await provider.hedera_signAndExecuteTransaction({
        signerAccountId: `hedera:${move.network}:${move.params.holder}`,
        transactionList: move.bytes,
      });
      return res.transactionId;
    },
    async signMessage(accountId, message) {
      if (current !== accountId) throw new Error(`connected account ${current} is not ${accountId}`);
      surface();
      const res = await provider.hedera_signMessage({
        signerAccountId: `hedera:${network}:${accountId}`,
        message,
      });
      return res.signatureMap;
    },
  };
}
