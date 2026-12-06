import { ISO_3166_ALPHA2, type LedgerSecured } from "@restaker/core";

/**
 * Helpers for the `/onboarding` flow (build plan Phase 3, tasks B3 and C1–C3): Check → Consent → Move.
 * The consent record and its hash are @restaker/core (consent.ts); nothing here talks to a server.
 */

export const ONBOARDING_STEPS = ["Check", "Consent", "Move"] as const;
export type OnboardingStep = 0 | 1 | 2;

export const MIRROR_ORIGIN = "https://mainnet-public.mirrornode.hedera.com";

/** The `/move` page with the holder and the chosen node prefilled. */
export function moveHref(holder: string, nodeId: number): string {
  return `/move?${new URLSearchParams({ holder, node: String(nodeId) }).toString()}`;
}

/**
 * How the holder makes the change. Ledger-secured accounts get the guided manual path (Section 3.1,
 * V3): change node in the wallet's own staking screen. "unsure" gets the move page, with the manual
 * path as the fallback if the wallet refuses.
 */
export type MoveRoute = "direct" | "manual" | "direct-then-manual";

export function moveRoute(ledger: LedgerSecured): MoveRoute {
  if (ledger === "yes") return "manual";
  if (ledger === "unsure") return "direct-then-manual";
  return "direct";
}

export interface CountryOption {
  code: string;
  name: string;
}

/** Every ISO 3166-1 alpha-2 code with its name in `locale`, sorted by name. */
export function countryOptions(locale = "en"): CountryOption[] {
  let names: Intl.DisplayNames | undefined;
  try {
    names = new Intl.DisplayNames([locale], { type: "region" });
  } catch {
    names = undefined;
  }
  return ISO_3166_ALPHA2.map((code) => ({ code, name: names?.of(code) ?? code })).sort((a, b) =>
    a.name.localeCompare(b.name, locale),
  );
}
