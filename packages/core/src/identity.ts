import { z } from "zod";
import { ALGO_VERSION } from "./ledger/build.ts";

/**
 * Agent identity and discoverability documents (build plan Phase 2 task H, gating test V16).
 *
 * Pure builders only: every value that exists on chain (accounts, topics, the UAID) is an explicit input, never a
 * default. tools/identity/render.ts prints these documents, and docs/verification/V16.md records the research.
 *
 * Specs read on 2026-12-06:
 * - HCS-11 Profile Metadata, https://hol.org/docs/standards/hcs-11 (moved from hashgraphonline.com). Status Draft.
 *   The page header says "Version: 1.1"; its table of contents and changelog say 1.0.1 (pending). The profile's own
 *   `version` field is "1.0" in every example on that page and in standards-sdk 0.1.192 (`src/hcs-11`).
 * - HCS-14 Universal Agent ID, https://hol.org/docs/standards/hcs-14. Status Draft, no version number.
 *   Reference implementation: @hashgraphonline/standards-sdk 0.1.192 (`src/hcs-14/{canonical,did,base58}.ts`).
 */

export const HCS11_SPEC_URL = "https://hol.org/docs/standards/hcs-11";
export const HCS14_SPEC_URL = "https://hol.org/docs/standards/hcs-14";

/** The profile document's `version` field (HCS-11 examples and standards-sdk 0.1.192 both write "1.0"). */
export const HCS11_PROFILE_VERSION = "1.0";
/** HCS-11 `type`: 1 = AI agent (0 personal, 2 MCP server, 3 Flora). */
export const HCS11_TYPE_AI_AGENT = 1;
/** HCS-11 `aiAgent.type`: 0 = manual (answers requests), 1 = autonomous. Restaker runs on a daily schedule. */
export const HCS11_AI_AGENT_AUTONOMOUS = 1;

/** HCS-11 `aiAgent.capabilities` enum, as listed in the spec (and `AIAgentCapability` in the SDK). */
export const HCS11_CAPABILITY = {
  TEXT_GENERATION: 0,
  IMAGE_GENERATION: 1,
  AUDIO_GENERATION: 2,
  VIDEO_GENERATION: 3,
  CODE_GENERATION: 4,
  LANGUAGE_TRANSLATION: 5,
  SUMMARIZATION_EXTRACTION: 6,
  KNOWLEDGE_RETRIEVAL: 7,
  DATA_INTEGRATION: 8,
  MARKET_INTELLIGENCE: 9,
  TRANSACTION_ANALYTICS: 10,
  SMART_CONTRACT_AUDIT: 11,
  GOVERNANCE_FACILITATION: 12,
  SECURITY_MONITORING: 13,
  COMPLIANCE_ANALYSIS: 14,
  FRAUD_DETECTION: 15,
  MULTI_AGENT_COORDINATION: 16,
  API_INTEGRATION: 17,
  WORKFLOW_AUTOMATION: 18,
} as const;
const MAX_CAPABILITY = 18;

/**
 * What Restaker does, in HCS-11 terms: it analyses staking and reward data (transaction analytics) and runs a daily
 * scan-allocate-publish job (workflow automation). It generates no content, so no generation capability is claimed.
 */
export const RESTAKER_CAPABILITIES: readonly number[] = [
  HCS11_CAPABILITY.TRANSACTION_ANALYTICS,
  HCS11_CAPABILITY.WORKFLOW_AUTOMATION,
];

/** HCS-11 predefined social platforms (the SDK also accepts "website" and "x"). */
export const HCS11_SOCIAL_PLATFORMS = [
  "twitter",
  "github",
  "discord",
  "telegram",
  "linkedin",
  "youtube",
] as const;

export const HederaNetworkSchema = z.enum(["mainnet", "testnet"]);
export type HederaNetwork = z.infer<typeof HederaNetworkSchema>;

/** 0.0.N in canonical form (no leading zeros, no alias, no checksum). Accounts and topics alike. */
const entityId = z.string().regex(/^0\.0\.[1-9]\d{0,18}$/, "not a canonical 0.0.N entity ID");
const httpsUrl = z.url({ protocol: /^https$/, error: "not an https URL" });
/** A UAID string, either target: `uaid:aid:<id>[;k=v]*` or `uaid:did:<id>[;k=v]*` (HCS-14). */
export const UaidSchema = z
  .string()
  .regex(/^uaid:(aid|did):[^;\s]+(;[A-Za-z]+=[^;\s]+)*$/, "not an HCS-14 UAID (uaid:aid:… or uaid:did:…)");
/** HCS-11 profileImage: an HRL (hcs://1 or hcs://2), ipfs://, ar:// or https:// URI. */
const profileImage = z
  .string()
  .regex(
    /^(hcs:\/\/[12]\/0\.0\.[1-9]\d{0,18}|ipfs:\/\/\S+|ar:\/\/\S+|https:\/\/\S+)$/,
    "not an HCS-11 image URI",
  );

// ---------------------------------------------------------------------------------------------------
// HCS-14: UAID helpers
// ---------------------------------------------------------------------------------------------------

/** CAIP-10 Hedera account ID, the HCS-14 `nativeId`: `hedera:<network>:0.0.N`. */
export function hederaCaip10(network: HederaNetwork, accountId: string): string {
  return `hedera:${HederaNetworkSchema.parse(network)}:${entityId.parse(accountId)}`;
}

/** HCS-14 routing parameters. They are written in this order, which is the SDK's (`buildParamString`). */
export interface UaidParams {
  uid?: string;
  registry?: string;
  proto?: string;
  nativeId?: string;
  domain?: string;
  src?: string;
}
const PARAM_ORDER = ["uid", "registry", "proto", "nativeId", "domain", "src"] as const;

function paramString(params: UaidParams): string {
  return PARAM_ORDER.flatMap((k) => {
    const v = params[k];
    if (v === undefined || v === "") return [];
    if (/[;\s=]/.test(v)) throw new RangeError(`UAID param ${k} must not contain ';', '=' or spaces: ${v}`);
    return [`${k}=${v}`];
  }).join(";");
}

const BASE58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

/** Base58, Bitcoin alphabet; each leading zero byte becomes "1" (same output as the SDK's `base58Encode`). */
export function base58Encode(bytes: Uint8Array): string {
  let zeros = 0;
  while (zeros < bytes.length && bytes[zeros] === 0) zeros++;
  const digits: number[] = [];
  for (let i = zeros; i < bytes.length; i++) {
    let carry = bytes[i] ?? 0;
    for (let j = 0; j < digits.length; j++) {
      const val = (digits[j] ?? 0) * 256 + carry;
      digits[j] = val % 58;
      carry = Math.floor(val / 58);
    }
    while (carry > 0) {
      digits.push(carry % 58);
      carry = Math.floor(carry / 58);
    }
  }
  return (
    "1".repeat(zeros) +
    digits
      .reverse()
      .map((d) => BASE58[d])
      .join("")
  );
}

/**
 * UAID for an existing DID (HCS-14 "DID target"; HCS-11 says agents should use this form). Not hash-derived: the id is
 * the DID's method-specific id, cut at the first `;`, `?` or `#`. For `did:hedera` the network prefix is dropped. When
 * the id was cut, `src` carries the full DID as multibase base58btc. Same output as the SDK's
 * `HCS14Client.createUaid(did, params)` in 0.1.192. The DID itself (for `did:hedera`, a key plus a DID topic) comes from
 * the Hiero registrar on chain, so a Restaker UAID of this form is known only after that step.
 */
export function uaidFromDid(did: string, params: UaidParams = {}): string {
  const m = /^did:([a-z0-9]+):(.+)$/.exec(did);
  if (!m) throw new RangeError(`not a DID: ${did}`);
  const method = m[1] as string;
  const idPart = m[2] as string;
  const cut = idPart.search(/[;?#]/);
  let id = cut === -1 ? idPart : idPart.slice(0, cut);
  if (method === "hedera") id = id.replace(/^(mainnet|testnet|previewnet|devnet):/, "");
  if (id === "") throw new RangeError(`DID has an empty method-specific id: ${did}`);
  const withSrc: UaidParams =
    cut !== -1 && params.src === undefined
      ? { ...params, src: `z${base58Encode(new TextEncoder().encode(did))}` }
      : params;
  const ps = paramString(withSrc);
  return ps ? `uaid:did:${id};${ps}` : `uaid:did:${id}`;
}

export const UaidAgentDataSchema = z.strictObject({
  registry: z.string().trim().min(1),
  name: z.string().trim().min(1),
  /** The agent's version (the spec: "bump version" for a distinct deployment), not the spec version. */
  version: z.string().trim().min(1),
  protocol: z.string().trim().min(1),
  nativeId: z.string().trim().min(1),
  /** HCS-14 skill enums (0-39 core, 100+ OASF). Not the HCS-11 capability enum. */
  skills: z.array(z.number().int().nonnegative()),
});
export type UaidAgentData = z.input<typeof UaidAgentDataSchema>;

/**
 * The canonical JSON hashed into a `uaid:aid` id. Normalisation per HCS-14: trim everything, lowercase registry and
 * protocol, sort skills numerically.
 *
 * KEY ORDER: the spec text says keys are "serialized in alphabetical order", but its own Test Vector 1 and the SDK
 * 0.1.192 (`canonical.ts`) use skills, name, nativeId, protocol, registry, version. The two orders hash differently.
 * This follows the SDK, because the SDK and the Registry Broker are what will resolve it. Re-check on SDK upgrades.
 */
export function uaidAidCanonicalJson(input: UaidAgentData): string {
  const d = UaidAgentDataSchema.parse(input);
  const registry = d.registry.toLowerCase();
  const protocol = d.protocol.toLowerCase();
  if (
    protocol === "hcs-10" &&
    !/^hedera:(mainnet|testnet|previewnet|devnet):\d+\.\d+\.\d+$/.test(d.nativeId)
  ) {
    throw new RangeError(
      "HCS-14: for protocol hcs-10, nativeId must be CAIP-10 (hedera:<network>:<account>)",
    );
  }
  const skills = [...d.skills].sort((a, b) => a - b);
  return JSON.stringify({
    skills,
    name: d.name,
    nativeId: d.nativeId,
    protocol,
    registry,
    version: d.version,
  });
}

interface Digester {
  digest(algorithm: "SHA-384", data: Uint8Array): Promise<ArrayBuffer>;
}

/**
 * `uaid:aid:<base58(sha384(canonical JSON))>;uid=…;registry=…;nativeId=…` (HCS-14 "AID target"). Deterministic from
 * the inputs: no network call. Defaults match the SDK's `createUaid(data, params)`: uid "0", registry and nativeId
 * from the data. This is the form a self-issued UAID takes; the Registry Broker returns its own UAID on registration.
 */
export async function uaidAid(input: UaidAgentData, params: UaidParams = {}): Promise<string> {
  const canonical = uaidAidCanonicalJson(input);
  const parsed = JSON.parse(canonical) as { registry: string; nativeId: string };
  // Typed loosely on purpose: crypto.subtle is undefined in a browser page served over plain HTTP.
  const subtle = (globalThis as { crypto?: { subtle?: Digester } }).crypto?.subtle;
  if (!subtle)
    throw new Error("Web Crypto is not available here (browsers expose it only on HTTPS or localhost)");
  const digest = new Uint8Array(await subtle.digest("SHA-384", new TextEncoder().encode(canonical)));
  const ps = paramString({
    ...params,
    uid: params.uid ?? "0",
    registry: params.registry ?? parsed.registry,
    nativeId: params.nativeId ?? parsed.nativeId,
  });
  return `uaid:aid:${base58Encode(digest)};${ps}`;
}

// ---------------------------------------------------------------------------------------------------
// HCS-11: the Restaker agent profile
// ---------------------------------------------------------------------------------------------------

const SocialSchema = z.strictObject({ platform: z.string().min(1), handle: z.string().min(1) });

/** HCS-11 AI-agent profile, the fields Restaker uses (the spec allows more; none are invented here). */
export const Hcs11AgentProfileSchema = z.strictObject({
  version: z.string().min(1),
  type: z.literal(HCS11_TYPE_AI_AGENT),
  display_name: z.string().min(1),
  /** Required by the HCS-11 base-field table ("UAID (uaid:did:...) for the subject"). */
  uaid: UaidSchema,
  alias: z.string().min(1).optional(),
  bio: z.string().min(1).optional(),
  socials: z.array(SocialSchema).optional(),
  profileImage: profileImage.optional(),
  properties: z.record(z.string(), z.unknown()).optional(),
  aiAgent: z.strictObject({
    type: z.union([z.literal(0), z.literal(1)]),
    capabilities: z.array(z.number().int().min(0).max(MAX_CAPABILITY)).min(1),
    model: z.string().min(1),
    creator: z.string().min(1).optional(),
  }),
});
export type Hcs11AgentProfile = z.infer<typeof Hcs11AgentProfileSchema>;

export const RestakerProfileInputSchema = z.strictObject({
  network: HederaNetworkSchema,
  /** The UAID: from `HCS14Client.createUaid` (did form, after the Hiero DID exists) or the Registry Broker. */
  uaid: UaidSchema,
  /** The HCS ledger topic (Section 4.3). It never changes, so it is safe in an immutable profile. */
  ledgerTopicId: entityId,
  websiteUrl: httpsUrl,
  termsUrl: httpsUrl,
  profileImage: profileImage.optional(),
  socials: z
    .array(z.strictObject({ platform: z.enum(HCS11_SOCIAL_PLATFORMS), handle: z.string().min(1) }))
    .optional(),
  creator: z.string().min(1).optional(),
  capabilities: z.array(z.number().int().min(0).max(MAX_CAPABILITY)).min(1).optional(),
});
export type RestakerProfileInput = z.input<typeof RestakerProfileInputSchema>;

export const RESTAKER_DISPLAY_NAME = "Restaker";
export const RESTAKER_ALIAS = "restaker";
export const RESTAKER_BIO =
  "Non-custodial Hedera staking-node rebalancer. It proposes stake moves that the holder signs, and publishes " +
  "every decision to a public HCS ledger topic.";
export const WELL_KNOWN_PATH = "/.well-known/restaker.json";

/** `https://site/` + `/.well-known/restaker.json`, without a double slash. */
export function wellKnownUrl(websiteUrl: string): string {
  return new URL(WELL_KNOWN_PATH, httpsUrl.parse(websiteUrl)).toString();
}

/**
 * The HCS-11 profile for the Restaker agent. It is inscribed once (HCS-1 file topic) and found through the agent
 * account's memo `hcs-11:hcs://1/<profile topic>`, so a profile change costs a new inscription and a memo update.
 * For that reason it holds only stable facts and points to /.well-known/restaker.json for anything that changes, such
 * as the algorithm version. `aiAgent.model` is the allocator version that was current when the profile was built:
 * decisions are deterministic, and no language model makes them.
 */
export function restakerHcs11Profile(input: RestakerProfileInput): Hcs11AgentProfile {
  const i = RestakerProfileInputSchema.parse(input);
  const profile: Hcs11AgentProfile = {
    version: HCS11_PROFILE_VERSION,
    type: HCS11_TYPE_AI_AGENT,
    display_name: RESTAKER_DISPLAY_NAME,
    uaid: i.uaid,
    alias: RESTAKER_ALIAS,
    bio: RESTAKER_BIO,
    ...(i.socials ? { socials: i.socials } : {}),
    ...(i.profileImage ? { profileImage: i.profileImage } : {}),
    properties: {
      website: i.websiteUrl,
      terms: i.termsUrl,
      wellKnown: wellKnownUrl(i.websiteUrl),
      network: `hedera:${i.network}`,
      ledgerTopicId: i.ledgerTopicId,
    },
    aiAgent: {
      type: HCS11_AI_AGENT_AUTONOMOUS,
      capabilities: [...(i.capabilities ?? RESTAKER_CAPABILITIES)].sort((a, b) => a - b),
      model: ALGO_VERSION,
      ...(i.creator ? { creator: i.creator } : {}),
    },
  };
  return Hcs11AgentProfileSchema.parse(profile);
}

/** The agent account memo that points to the profile (HCS-11 "Account Memo Format"). Max 100 bytes on Hedera. */
export function hcs11AccountMemo(profileTopicId: string): string {
  return `hcs-11:hcs://1/${entityId.parse(profileTopicId)}`;
}

// ---------------------------------------------------------------------------------------------------
// /.well-known/restaker.json
// ---------------------------------------------------------------------------------------------------

/** Restaker's own discovery document (build plan Section 4.3 and Phase 2 task H). Not an external standard. */
export const WellKnownRestakerSchema = z.strictObject({
  /** Document schema version. */
  v: z.literal(1),
  name: z.literal(RESTAKER_DISPLAY_NAME),
  network: z.enum(["hedera:mainnet", "hedera:testnet"]),
  agentAccountId: entityId,
  ledgerTopicId: entityId,
  algoVersion: z.string().min(1),
  termsUrl: httpsUrl,
  /** The HCS-11 profile topic; null until the profile is inscribed. */
  hcs11ProfileTopicId: entityId.nullable(),
  /** `hcs://1/<profile topic>`, the HRL the account memo carries; null with the topic. */
  hcs11ProfileHrl: z
    .string()
    .regex(/^hcs:\/\/1\/0\.0\.[1-9]\d{0,18}$/)
    .nullable(),
  /** The HCS-14 UAID; null until it exists. */
  uaid: UaidSchema.nullable(),
});
export type WellKnownRestaker = z.infer<typeof WellKnownRestakerSchema>;

export const WellKnownInputSchema = z.strictObject({
  network: HederaNetworkSchema,
  agentAccountId: entityId,
  ledgerTopicId: entityId,
  termsUrl: httpsUrl,
  /** Pass null explicitly while the profile is not inscribed; it is never guessed. */
  hcs11ProfileTopicId: entityId.nullable(),
  uaid: UaidSchema.nullable(),
  /** Defaults to ALGO_VERSION, the version this build publishes in its `algo` ledger messages. */
  algoVersion: z.string().min(1).optional(),
});
export type WellKnownInput = z.input<typeof WellKnownInputSchema>;

export function wellKnownRestaker(input: WellKnownInput): WellKnownRestaker {
  const i = WellKnownInputSchema.parse(input);
  return WellKnownRestakerSchema.parse({
    v: 1,
    name: RESTAKER_DISPLAY_NAME,
    network: `hedera:${i.network}`,
    agentAccountId: i.agentAccountId,
    ledgerTopicId: i.ledgerTopicId,
    algoVersion: i.algoVersion ?? ALGO_VERSION,
    termsUrl: i.termsUrl,
    hcs11ProfileTopicId: i.hcs11ProfileTopicId,
    hcs11ProfileHrl: i.hcs11ProfileTopicId === null ? null : `hcs://1/${i.hcs11ProfileTopicId}`,
    uaid: i.uaid,
  });
}
