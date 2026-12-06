import { z } from "zod";
import { DEFAULT_FEE_TERMS } from "./fee.ts";
import type { Tier } from "./fee-policy.ts";

/**
 * Disclosures, consent and the geo gate (build plan Section 3.8, Phase 3 task C2).
 *
 * The holder sees the disclosures for their tier, acknowledges each one, declares where they live and
 * answers "Is this account secured by a Ledger?". That becomes a consent record. Its canonical JSON
 * (sorted keys, no whitespace) is hashed with SHA-256, so the same record gives the same hash in the
 * browser and on a server. Hashing uses the Web Crypto API (Node 20+ and browsers): core stays I/O-free
 * and imports nothing from node:.
 *
 * Nothing here is legal advice. The disclosure wording and the geo gate wait for counsel's review.
 */

/**
 * Version of the terms a consent record is given under. Terms versions are hashed into consents
 * (Section 3.8, Phase 4 task 1). The full terms of service are not written yet: this is a draft.
 */
export const TERMS_VERSION = "draft-2026-12-06";

/** ISO 3166-1 alpha-2: the 249 officially assigned codes. Reserved and user-assigned codes (EU, UK, XK) are not in it. */
export const ISO_3166_ALPHA2: readonly string[] = Object.freeze(
  (
    "AD AE AF AG AI AL AM AO AQ AR AS AT AU AW AX AZ BA BB BD BE BF BG BH BI BJ BL BM BN BO BQ BR BS BT BV BW " +
    "BY BZ CA CC CD CF CG CH CI CK CL CM CN CO CR CU CV CW CX CY CZ DE DJ DK DM DO DZ EC EE EG EH ER ES ET FI " +
    "FJ FK FM FO FR GA GB GD GE GF GG GH GI GL GM GN GP GQ GR GS GT GU GW GY HK HM HN HR HT HU ID IE IL IM IN " +
    "IO IQ IR IS IT JE JM JO JP KE KG KH KI KM KN KP KR KW KY KZ LA LB LC LI LK LR LS LT LU LV LY MA MC MD ME " +
    "MF MG MH MK ML MM MN MO MP MQ MR MS MT MU MV MW MX MY MZ NA NC NE NF NG NI NL NO NP NR NU NZ OM PA PE PF " +
    "PG PH PK PL PM PN PR PS PT PW PY QA RE RO RS RU RW SA SB SC SD SE SG SH SI SJ SK SL SM SN SO SR SS ST SV " +
    "SX SY SZ TC TD TF TG TH TJ TK TL TM TN TO TR TT TV TW TZ UA UG UM US UY UZ VA VC VE VG VI VN VU WF WS YE " +
    "YT ZA ZM ZW"
  ).split(" "),
);
const COUNTRY_SET: ReadonlySet<string> = new Set(ISO_3166_ALPHA2);

export function isCountryCode(code: string): boolean {
  return COUNTRY_SET.has(code);
}

// ---------------------------------------------------------------------------------------------------
// Disclosures
// ---------------------------------------------------------------------------------------------------

export const DISCLOSURE_IDS = [
  "non-custodial",
  "not-advice",
  "rates-can-fall",
  "no-guarantee",
  "move-day",
  "holder-signs",
  "fee-basis",
  "revoke-allowance",
  "excluded-jurisdictions",
] as const;
export const DisclosureIdSchema = z.enum(DISCLOSURE_IDS);
export type DisclosureId = z.infer<typeof DisclosureIdSchema>;

export interface Disclosure {
  /** Stable ID, recorded in consents. Never reuse an ID for a different meaning: add a new one. */
  id: DisclosureId;
  title: string;
  /** Plain text, rendered as text (never as HTML). */
  text: string;
  /** Tiers that must see and acknowledge it. */
  tiers: readonly Tier[];
}

const FEE_PERCENT = `${DEFAULT_FEE_TERMS.feeBps / 100n}%`;
const BOTH: readonly Tier[] = Object.freeze(["free", "paid"]);
const PAID: readonly Tier[] = Object.freeze(["paid"]);

/**
 * The Section 3.8 list (Nigeria Rule 4(7) as the global baseline), in display order. Paid-tier texts say
 * the paid tier is not live: Restaker charges nothing today. Wording is a draft for counsel's review.
 */
export const DISCLOSURES: readonly Disclosure[] = Object.freeze([
  {
    id: "non-custodial",
    title: "Restaker never holds your keys or your HBAR",
    text:
      "Restaker never holds your private keys and never holds your HBAR. Staking on Hedera does not lock " +
      "or move your HBAR: it stays in your own account, and you can spend it or change node at any time.",
    tiers: BOTH,
  },
  {
    id: "not-advice",
    title: "This is not investment advice",
    text:
      "Restaker reads public Hedera network data and applies one published, versioned rule to it. The " +
      "same data gives the same answer for everyone. This is general information, not investment advice " +
      "and not a recommendation based on your personal circumstances. You decide whether to move and to " +
      "which node; every eligible node is shown, and you can pick any of them.",
    tiers: BOTH,
  },
  {
    id: "rates-can-fall",
    title: "Rates are set by the protocol and can fall",
    text:
      "Staking reward rates are set by the Hedera protocol, not by Restaker. Rewards are paid from the " +
      "network's reward account 0.0.800. Under HIP-782, when that account's unreserved balance falls " +
      "below 85 million HBAR, the rate for every staker is reduced, and it falls further as the balance " +
      "falls. A node's rate is also diluted when the stake on it passes its cap.",
    tiers: BOTH,
  },
  {
    id: "no-guarantee",
    title: "No guarantee",
    text:
      "Restaker does not guarantee any reward, rate or outcome. A node with room today can fill up, " +
      "change or leave the network later, and the rate it pays can then drop, or stop.",
    tiers: BOTH,
  },
  {
    id: "move-day",
    title: "The day you move earns nothing",
    text:
      "The staking day (UTC) on which you change node earns nothing at the old node's rate: the network " +
      "does not reward that day on either node. Rewards at the new node's rate start the next day. A " +
      "move pays off only if the gain over the following days is larger than that lost day.",
    tiers: BOTH,
  },
  {
    id: "holder-signs",
    title: "You sign every change in your own wallet",
    text:
      "Restaker never changes your account. Every change of node is a transaction you sign yourself, in " +
      "your own wallet, and pay the network fee for (about $0.0002). Before you sign, check that your " +
      "wallet shows an account update that only sets your staked node.",
    tiers: BOTH,
  },
  {
    id: "fee-basis",
    title: "Paid tier: the fee basis and the counterfactual (not live)",
    text:
      "The paid tier is not live, and Restaker charges nothing today. If it launches, the fee would be " +
      `${FEE_PERCENT} of the extra reward only, for ${DEFAULT_FEE_TERMS.horizonDays} days after a move. ` +
      "The extra reward is measured against the counterfactual: the rate your old node actually published " +
      "each day (0 for a removed node), read from Restaker's own archived daily snapshots of the public " +
      "Hedera mirror node. The first assessment subtracts the day the move forfeited. If the gap closes, " +
      "the fee falls to 0; it is never negative.",
    tiers: PAID,
  },
  {
    id: "revoke-allowance",
    title: "Paid tier: how to revoke the allowance (not live)",
    text:
      "The paid tier is not live. If it launches, the fee would be collected through a capped HBAR " +
      "allowance you approve once in your wallet. You can revoke it at any time by approving an allowance " +
      "of 0 HBAR to Restaker's account, in your wallet or with the revoke button on the dashboard. After " +
      "that Restaker cannot collect anything from your account.",
    tiers: PAID,
  },
  {
    id: "excluded-jurisdictions",
    title: "Paid tier: excluded jurisdictions (not live)",
    text:
      "The paid tier is not offered anywhere until written legal opinions are received. When it opens, " +
      "residents of Nigeria and of the European Union stay excluded, and the United States stays excluded " +
      "until a US legal opinion is received. You declare where you live, and access is also checked " +
      "against your location.",
    tiers: PAID,
  },
] satisfies Disclosure[]);

/** The disclosures a tier must see and acknowledge, in display order. */
export function disclosuresFor(tier: Tier): readonly Disclosure[] {
  return DISCLOSURES.filter((d) => d.tiers.includes(tier));
}

// ---------------------------------------------------------------------------------------------------
// Consent record
// ---------------------------------------------------------------------------------------------------

export const ConsentTierSchema = z.enum(["free", "paid"]);
/** Answer to "Is this account secured by a Ledger?" (Phase 3 task B3). */
/**
 * How the holder appears on Restaker's public HCS ledger: by account ID, or by a salted code (h:...).
 * Owner decision 2026-12-06 (ADR-0014): the code stays an option, and the holder is told plainly before
 * choosing it that it is not full anonymity.
 */
export const LedgerIdentitySchema = z.enum(["account", "code"]);
export type LedgerIdentity = z.infer<typeof LedgerIdentitySchema>;

/** Shown next to the choice, before the holder makes it. */
export const LEDGER_CODE_DISCLOSURE =
  "With a code, your account ID is replaced by a code on our public ledger. This is not full " +
  "anonymity: the amounts, nodes and dates published with the code, and your own transactions on " +
  "Hedera, which are public, can still link the code to your account.";

export const LedgerSecuredSchema = z.enum(["yes", "no", "unsure"]);
export type LedgerSecured = z.infer<typeof LedgerSecuredSchema>;

/** 0.0.N in canonical form (no leading zeros), so the string form is unique and hashes are stable. */
const accountId = z.string().regex(/^0\.0\.[1-9]\d{0,18}$/, "not a canonical 0.0.N account ID");
const countryCode = z
  .string()
  .regex(/^[A-Z]{2}$/, "not an ISO 3166-1 alpha-2 code")
  .refine(isCountryCode, "not an assigned ISO 3166-1 alpha-2 code");

export const ConsentRecordSchema = z
  .strictObject({
    /** Record schema version. */
    v: z.literal(1),
    accountId,
    termsVersion: z.string().regex(/^[\w.-]{1,64}$/, "not a terms version"),
    /** Disclosures shown to and acknowledged by the holder. Order is not significant. */
    disclosures: z.array(DisclosureIdSchema).min(1).max(DISCLOSURE_IDS.length),
    /** Country of residence, declared by the holder (ISO 3166-1 alpha-2). */
    residence: countryCode,
    tier: ConsentTierSchema,
    ledgerSecured: LedgerSecuredSchema,
    /**
     * How the holder chose to appear on the public ledger, after seeing LEDGER_CODE_DISCLOSURE. Optional
     * so records made before the choice existed keep their hash.
     */
    ledgerIdentity: LedgerIdentitySchema.optional(),
    /** When consent was given: UTC, millisecond precision, as Date.toISOString() writes it. */
    at: z.iso.datetime({ precision: 3 }),
  })
  .superRefine((r, ctx) => {
    if (new Set(r.disclosures).size !== r.disclosures.length) {
      ctx.addIssue({ code: "custom", path: ["disclosures"], message: "duplicate disclosure ID" });
    }
    for (const d of disclosuresFor(r.tier)) {
      if (!r.disclosures.includes(d.id)) {
        ctx.addIssue({
          code: "custom",
          path: ["disclosures"],
          message: `the ${r.tier} tier requires disclosure "${d.id}"`,
        });
      }
    }
  });
export type ConsentRecord = z.infer<typeof ConsentRecordSchema>;

export interface ConsentInput {
  accountId: string;
  disclosures: readonly DisclosureId[];
  residence: string;
  tier: Tier;
  ledgerSecured: LedgerSecured;
  ledgerIdentity?: LedgerIdentity;
  at: Date;
}

/** Builds and validates a record under the current TERMS_VERSION. Throws a ZodError if it is invalid. */
export function createConsentRecord(input: ConsentInput): ConsentRecord {
  return ConsentRecordSchema.parse({
    v: 1,
    accountId: input.accountId,
    termsVersion: TERMS_VERSION,
    disclosures: [...input.disclosures],
    residence: input.residence,
    tier: input.tier,
    ledgerSecured: input.ledgerSecured,
    ...(input.ledgerIdentity === undefined ? {} : { ledgerIdentity: input.ledgerIdentity }),
    at: input.at.toISOString(),
  });
}

type Json = string | number | boolean | null | readonly Json[] | { readonly [key: string]: Json };

function canonicalJson(value: Json): string {
  if (Array.isArray(value)) return `[${value.map((v: Json) => canonicalJson(v)).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const obj = value as { readonly [key: string]: Json };
    const keys = Object.keys(obj).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k] ?? null)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

/**
 * Canonical serialisation: the record is validated, the disclosure IDs are sorted, object keys are
 * sorted, and there is no whitespace. Two records that mean the same thing serialise identically.
 */
export function canonicalConsentJson(record: ConsentRecord): string {
  const { ledgerIdentity, ...r } = ConsentRecordSchema.parse(record);
  // An absent choice is left out entirely, so records made before it existed keep their hash.
  return canonicalJson({
    ...r,
    disclosures: [...r.disclosures].sort(),
    ...(ledgerIdentity === undefined ? {} : { ledgerIdentity }),
  });
}

interface Digester {
  digest(algorithm: "SHA-256", data: Uint8Array): Promise<ArrayBuffer>;
}

/** SHA-256 of the UTF-8 text, lowercase hex, through the Web Crypto API. */
export async function sha256Hex(text: string): Promise<string> {
  // Typed loosely on purpose: crypto.subtle is undefined in a browser page served over plain HTTP.
  const subtle = (globalThis as { crypto?: { subtle?: Digester } }).crypto?.subtle;
  if (!subtle) {
    throw new Error("Web Crypto is not available here (browsers expose it only on HTTPS or localhost)");
  }
  const digest = await subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

/** The consent hash: sha256 hex of canonicalConsentJson(record). */
export async function consentHash(record: ConsentRecord): Promise<string> {
  return sha256Hex(canonicalConsentJson(record));
}

// ---------------------------------------------------------------------------------------------------
// Geo gate
// ---------------------------------------------------------------------------------------------------

export interface TierGeoGate {
  /** "all", or the only countries the tier is open to. */
  allowed: "all" | readonly string[];
  /** Countries refused even when listed in `allowed`, each with the reason shown to the holder. */
  blocked: Readonly<Record<string, string>>;
  /** Reason shown when `allowed` is a list and the country is not in it. */
  closedReason: string;
}
export type GeoGateConfig = Readonly<Record<Tier, TierGeoGate>>;

export type GeoGateResult =
  { allowed: true } | { allowed: false; reason: "unknown-country" | "blocked" | "not-open"; message: string };

/** EU member states, plus the EU outermost regions and Åland that have their own ISO code. */
export const EU_COUNTRY_CODES: readonly string[] = Object.freeze([
  ..."AT BE BG CY CZ DE DK EE ES FI FR GR HR HU IE IT LT LU LV MT NL PL PT RO SE SI SK".split(" "),
  ..."AX GF GP MF MQ RE YT".split(" "),
]);
/** The United States and its territories that have their own ISO code. */
export const US_COUNTRY_CODES: readonly string[] = Object.freeze("US AS GU MP PR UM VI".split(" "));

const NG_REASON =
  "Residents of Nigeria are excluded from the paid tier and from personalised recommendations until " +
  "counsel's opinion on the SEC Nigeria rules is received.";
const EU_REASON =
  "Residents of the European Union are excluded from the paid tier until counsel's opinion on MiCA is " +
  "received.";
const US_REASON = "The paid tier stays off in the United States until a US legal opinion is received.";

/** Section 3.8 exclusions for the paid tier, kept even after other countries open. */
export const PAID_TIER_BLOCKED: Readonly<Record<string, string>> = Object.freeze({
  NG: NG_REASON,
  ...Object.fromEntries(EU_COUNTRY_CODES.map((c) => [c, EU_REASON])),
  ...Object.fromEntries(US_COUNTRY_CODES.map((c) => [c, US_REASON])),
});

/**
 * Today's gate: the free tier (general information and holder-signed moves) is open everywhere; the paid
 * tier is open nowhere until written legal opinions arrive (Phase 4 gate). When an opinion clears a
 * country, add it to paid.allowed; the Section 3.8 exclusions stay in paid.blocked.
 */
export const DEFAULT_GEO_GATE: GeoGateConfig = Object.freeze({
  free: { allowed: "all", blocked: {}, closedReason: "" },
  paid: {
    allowed: [],
    blocked: PAID_TIER_BLOCKED,
    closedReason:
      "The paid tier is not available yet, anywhere. It waits for written legal opinions. Restaker " +
      "charges nothing today.",
  },
});

/** Whether a holder who declared `country` may use `tier`. Blocked wins over allowed. */
export function geoGate(
  country: string,
  tier: Tier,
  config: GeoGateConfig = DEFAULT_GEO_GATE,
): GeoGateResult {
  return checkGate(country, config[tier]);
}

/**
 * Personalised recommendations: showing a holder which node Restaker's rule picks for their own account.
 * Section 3.8 excludes residents of Nigeria from them, on top of the paid tier: the proposed SEC Nigeria
 * Rules (Rule 4(11)) cover services that monitor or rebalance under a mandate, AI tools included, and
 * list robo-advisory as a VASP service. Open elsewhere. A refused holder still sees every eligible node,
 * in node order, and can move to any of them.
 */
export const DEFAULT_RECOMMENDATION_GATE: TierGeoGate = Object.freeze({
  allowed: "all",
  blocked: Object.freeze({
    NG:
      "Personalised recommendations are not offered to residents of Nigeria until counsel's opinion on " +
      "the proposed SEC Nigeria Rules (Rule 4(11)) is received.",
  }),
  closedReason: "",
});

/** Whether a holder who declared `country` may be shown a personalised recommendation (the rule's pick). */
export function recommendationGate(
  country: string,
  config: TierGeoGate = DEFAULT_RECOMMENDATION_GATE,
): GeoGateResult {
  return checkGate(country, config);
}

function checkGate(country: string, gate: TierGeoGate): GeoGateResult {
  if (!isCountryCode(country)) {
    return {
      allowed: false,
      reason: "unknown-country",
      message: "Choose your country of residence (an ISO 3166-1 alpha-2 code).",
    };
  }
  const blocked = Object.hasOwn(gate.blocked, country) ? gate.blocked[country] : undefined;
  if (blocked !== undefined) return { allowed: false, reason: "blocked", message: blocked };
  if (gate.allowed !== "all" && !gate.allowed.includes(country)) {
    return { allowed: false, reason: "not-open", message: gate.closedReason };
  }
  return { allowed: true };
}
