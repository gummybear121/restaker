import { type WellKnownRestaker, wellKnownRestaker } from "@restaker/core";

/**
 * GET /.well-known/restaker.json (build plan Phase 2 task H, V16): Restaker's discovery document, built by core's
 * wellKnownRestaker from server-only environment variables. The names match tools/identity/render.ts, which prints
 * the same document. The network is always mainnet: RESTAKER_NETWORK (the API's stake-move network) is not read.
 */
export const WELL_KNOWN_ENV = {
  agentAccountId: "RESTAKER_AGENT_ACCOUNT",
  ledgerTopicId: "RESTAKER_LEDGER_TOPIC",
  termsUrl: "RESTAKER_TERMS_URL",
  /** Optional: the HCS-11 profile topic (the HRL hcs://1/<topic> is derived from it). Unset or "none" = null. */
  hcs11ProfileTopicId: "RESTAKER_HCS11_TOPIC",
  /** Optional: the HCS-14 UAID. Unset or "none" = null. */
  uaid: "RESTAKER_UAID",
} as const;

type Env = Readonly<Record<string, string | undefined>>;

function read(env: Env, name: string): string | undefined {
  const v = env[name]?.trim();
  return v === undefined || v === "" ? undefined : v;
}

/** An optional value: unset, empty or "none" (render.ts's spelling) is null; anything else must pass the schema. */
function readNullable(env: Env, name: string): string | null {
  const v = read(env, name);
  return v === undefined || v === "none" ? null : v;
}

/**
 * The document, or null when a required value is unset or any value fails core's schema. Never fills in a
 * placeholder: a half-configured deployment serves 404, not a document that points at the wrong account.
 */
export function wellKnownFromEnv(env: Env): WellKnownRestaker | null {
  const agentAccountId = read(env, WELL_KNOWN_ENV.agentAccountId);
  const ledgerTopicId = read(env, WELL_KNOWN_ENV.ledgerTopicId);
  const termsUrl = read(env, WELL_KNOWN_ENV.termsUrl);
  if (agentAccountId === undefined || ledgerTopicId === undefined || termsUrl === undefined) return null;
  try {
    return wellKnownRestaker({
      network: "mainnet",
      agentAccountId,
      ledgerTopicId,
      termsUrl,
      hcs11ProfileTopicId: readNullable(env, WELL_KNOWN_ENV.hcs11ProfileTopicId),
      uaid: readNullable(env, WELL_KNOWN_ENV.uaid),
    });
  } catch {
    return null;
  }
}

/** Seconds a client or CDN may cache the document. */
export const WELL_KNOWN_MAX_AGE = 300;
