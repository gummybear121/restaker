"use client";

import { useRef, useState } from "react";
import type { ReactNode } from "react";
import { useRouter } from "next/navigation";

const NETWORK = process.env["NEXT_PUBLIC_RESTAKER_NETWORK"] === "mainnet" ? "mainnet" : "testnet";
const PROJECT_ID = process.env["NEXT_PUBLIC_REOWN_PROJECT_ID"] ?? "";

/**
 * Opens the holder's wallet (a Hedera extension such as HashPack, else the WalletConnect modal) and,
 * once an account is connected, goes to the dashboard to sign in as it: the dashboard asks for the
 * sign-in text and the wallet prompts for the signature. The wallet code loads only on click. Without
 * a Reown project ID it is a plain link to the dashboard.
 */
export function ConnectWallet({ className, children }: { className: string; children: ReactNode }) {
  const router = useRouter();
  const [account, setAccount] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  /** True between the click and the first connected account. */
  const wanted = useRef(false);

  if (!PROJECT_ID) {
    return (
      <a href="/dashboard" className={className}>
        {children}
      </a>
    );
  }

  const signIn = (a: string) => router.push(`/dashboard?account=${encodeURIComponent(a)}`);

  async function connect() {
    setError(null);
    setBusy(true);
    wanted.current = true;
    try {
      const { getWallet } = await import("../lib/wallet.ts");
      const w = await getWallet(PROJECT_ID, NETWORK);
      const current = w.account();
      if (current) {
        wanted.current = false;
        signIn(current);
        return;
      }
      w.onAccount((a) => {
        setAccount(a);
        if (a && wanted.current) {
          wanted.current = false;
          signIn(a);
        }
      });
      await w.open();
    } catch (e) {
      wanted.current = false;
      setError(`Wallet connection failed: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setBusy(false);
    }
  }

  return (
    <span className="connect-wallet">
      <button type="button" className={className} onClick={() => void connect()} disabled={busy}>
        {account ?? (busy ? "Connecting…" : children)}
      </button>
      {error && (
        <span className="connect-error" role="alert">
          {error}
        </span>
      )}
    </span>
  );
}
