"use client";

import type { SignMessage } from "../../lib/dashboard.ts";
import { DashboardPanel } from "./dashboard-panel.tsx";

const NETWORK = process.env["NEXT_PUBLIC_RESTAKER_NETWORK"] === "mainnet" ? "mainnet" : "testnet";
const PROJECT_ID = process.env["NEXT_PUBLIC_REOWN_PROJECT_ID"] ?? "";

/**
 * Signs the sign-in challenge with the connected wallet (hedera_signMessage). The wallet code loads only
 * when the holder signs. If no wallet is connected, the wallet modal opens and the holder signs again
 * once connected as the account they entered.
 */
const signWithWallet: SignMessage = async (accountId, message) => {
  const { getWallet } = await import("../../lib/wallet.ts");
  const w = await getWallet(PROJECT_ID, NETWORK);
  if (w.account() !== accountId) {
    await w.open();
    throw new Error(`Connect the wallet as ${accountId}, then sign again.`);
  }
  return w.signMessage(accountId, message);
};

/** The dashboard with wallet signing when a Reown project ID is configured; without one, it stops at the challenge. */
export function DashboardWithWallet() {
  return PROJECT_ID ? <DashboardPanel signMessage={signWithWallet} /> : <DashboardPanel />;
}
