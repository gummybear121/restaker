/**
 * Whether this browser has a wallet connection to restore, so pages can show the connected account
 * after a reload without the holder clicking Connect Wallet again. Holds only a marker and, for an
 * extension, its public extension id; the WalletConnect session itself lives in WalletConnect's own
 * storage. Kept apart from wallet.ts so checking it loads no wallet code.
 */
const KEY = "restaker.wallet";

/** The remembered connection: "" for a modal (QR/mobile) pairing, an extension id, or null for none. */
export function rememberedWallet(): string | null {
  try {
    return typeof window === "undefined" ? null : window.localStorage.getItem(KEY);
  } catch {
    return null;
  }
}

export function rememberWallet(extensionId: string | null): void {
  try {
    window.localStorage.setItem(KEY, extensionId ?? "");
  } catch {
    // Storage off (private mode): the holder connects again after a reload.
  }
}

export function forgetWallet(): void {
  try {
    window.localStorage.removeItem(KEY);
  } catch {
    // Nothing to forget.
  }
}
