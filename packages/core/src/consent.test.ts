import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  canonicalConsentJson,
  ConsentRecordSchema,
  consentHash,
  createConsentRecord,
  DEFAULT_GEO_GATE,
  DISCLOSURE_IDS,
  DISCLOSURES,
  disclosuresFor,
  EU_COUNTRY_CODES,
  geoGate,
  type GeoGateConfig,
  ISO_3166_ALPHA2,
  isCountryCode,
  LEDGER_CODE_DISCLOSURE,
  recommendationGate,
  sha256Hex,
  TERMS_VERSION,
} from "./consent.ts";

const FREE_IDS = [
  "non-custodial",
  "not-advice",
  "rates-can-fall",
  "no-guarantee",
  "move-day",
  "holder-signs",
];
const AT = new Date("2026-12-06T09:30:00.000Z");

function freeRecord() {
  return createConsentRecord({
    accountId: "0.0.10223690",
    disclosures: disclosuresFor("free").map((d) => d.id),
    residence: "GB",
    tier: "free",
    ledgerSecured: "no",
    at: AT,
  });
}

describe("disclosures", () => {
  it("have unique, stable IDs that match the catalogue", () => {
    expect(DISCLOSURES.map((d) => d.id)).toEqual([...DISCLOSURE_IDS]);
    expect(new Set(DISCLOSURE_IDS).size).toBe(DISCLOSURE_IDS.length);
  });

  it("free tier sees the general ones; paid tier sees all of them", () => {
    expect(disclosuresFor("free").map((d) => d.id)).toEqual(FREE_IDS);
    expect(disclosuresFor("paid").map((d) => d.id)).toEqual([...DISCLOSURE_IDS]);
  });

  it("paid-only texts say the paid tier is not live", () => {
    for (const d of DISCLOSURES.filter((x) => !x.tiers.includes("free"))) {
      expect(d.title).toContain("not live");
      expect(d.text).toMatch(/not live|not offered anywhere/);
    }
  });

  it("fee basis uses the fee terms (15%, 365 days) and names the counterfactual source", () => {
    const fee = DISCLOSURES.find((d) => d.id === "fee-basis");
    expect(fee?.text).toContain("15% of the extra reward only, for 365 days");
    expect(fee?.text).toContain("archived daily snapshots");
  });

  it("the rates disclosure names HIP-782 and the 0.0.800 reserve", () => {
    const rates = DISCLOSURES.find((d) => d.id === "rates-can-fall");
    expect(rates?.text).toContain("HIP-782");
    expect(rates?.text).toContain("0.0.800");
  });
});

describe("ISO 3166-1 alpha-2", () => {
  it("lists the 249 assigned codes once each", () => {
    expect(ISO_3166_ALPHA2).toHaveLength(249);
    expect(new Set(ISO_3166_ALPHA2).size).toBe(249);
    expect([...ISO_3166_ALPHA2].sort()).toEqual(ISO_3166_ALPHA2);
  });

  it("accepts assigned codes and refuses reserved, user-assigned and lowercase ones", () => {
    for (const c of ["NG", "US", "DE", "GB", "AX", "SS"]) expect(isCountryCode(c)).toBe(true);
    for (const c of ["UK", "EU", "XK", "ZZ", "gb", "G", "GBR", ""]) expect(isCountryCode(c)).toBe(false);
  });

  it("the EU list is the 27 member states plus 7 territories, all assigned codes", () => {
    expect(EU_COUNTRY_CODES).toHaveLength(34);
    for (const c of EU_COUNTRY_CODES) expect(isCountryCode(c)).toBe(true);
  });
});

describe("consent record", () => {
  it("is built under the current terms version", () => {
    const r = freeRecord();
    expect(r).toEqual({
      v: 1,
      accountId: "0.0.10223690",
      termsVersion: TERMS_VERSION,
      disclosures: FREE_IDS,
      residence: "GB",
      tier: "free",
      ledgerSecured: "no",
      at: "2026-12-06T09:30:00.000Z",
    });
  });

  it("is strict", () => {
    const ok = freeRecord();
    expect(ConsentRecordSchema.safeParse(ok).success).toBe(true);
    const bad: Record<string, unknown>[] = [
      { ...ok, extra: 1 },
      { ...ok, accountId: "0.0.010223690" },
      { ...ok, accountId: "0.1.5" },
      { ...ok, residence: "UK" },
      { ...ok, residence: "gb" },
      { ...ok, tier: "pro" },
      { ...ok, ledgerSecured: "maybe" },
      { ...ok, at: "2026-12-06T09:30:00Z" },
      { ...ok, at: "2026-12-06T10:30:00.000+01:00" },
      { ...ok, termsVersion: "" },
      { ...ok, termsVersion: "v 1" },
      { ...ok, disclosures: [...FREE_IDS, "non-custodial"] },
      { ...ok, disclosures: [...FREE_IDS, "made-up"] },
      { ...ok, disclosures: FREE_IDS.filter((d) => d !== "move-day") },
      { ...ok, v: 2 },
    ];
    for (const b of bad) expect(ConsentRecordSchema.safeParse(b).success, JSON.stringify(b)).toBe(false);
  });

  it("requires every disclosure of the tier", () => {
    expect(ConsentRecordSchema.safeParse({ ...freeRecord(), tier: "paid" }).success).toBe(false);
    const paid = { ...freeRecord(), tier: "paid", disclosures: [...DISCLOSURE_IDS] };
    expect(ConsentRecordSchema.safeParse(paid).success).toBe(true);
    expect(() =>
      createConsentRecord({
        accountId: "0.0.5",
        disclosures: ["non-custodial"],
        residence: "GB",
        tier: "free",
        ledgerSecured: "unsure",
        at: AT,
      }),
    ).toThrow();
  });
});

describe("canonical serialisation and hash", () => {
  const EXPECTED =
    '{"accountId":"0.0.10223690","at":"2026-12-06T09:30:00.000Z","disclosures":["holder-signs",' +
    '"move-day","no-guarantee","non-custodial","not-advice","rates-can-fall"],"ledgerSecured":"no",' +
    `"residence":"GB","termsVersion":"${TERMS_VERSION}","tier":"free","v":1}`;

  it("sorts keys and disclosure IDs, with no whitespace", () => {
    expect(canonicalConsentJson(freeRecord())).toBe(EXPECTED);
  });

  it("does not depend on key order or disclosure order", () => {
    const r = freeRecord();
    const shuffled = {
      v: r.v,
      tier: r.tier,
      disclosures: [...r.disclosures].reverse(),
      at: r.at,
      accountId: r.accountId,
      residence: r.residence,
      termsVersion: r.termsVersion,
      ledgerSecured: r.ledgerSecured,
    };
    expect(canonicalConsentJson(shuffled)).toBe(EXPECTED);
  });

  it("refuses an invalid record instead of hashing it", () => {
    expect(() => canonicalConsentJson({ ...freeRecord(), residence: "XK" })).toThrow();
  });

  it("sha256Hex matches known vectors and node:crypto", async () => {
    expect(await sha256Hex("abc")).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
    expect(await sha256Hex("")).toBe("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
    const text = "naïve ✓ 0.0.800";
    expect(await sha256Hex(text)).toBe(createHash("sha256").update(text, "utf8").digest("hex"));
  });

  it("consentHash is the sha256 of the canonical JSON and changes with any field", async () => {
    const r = freeRecord();
    const h = await consentHash(r);
    expect(h).toMatch(/^[0-9a-f]{64}$/);
    expect(h).toBe(createHash("sha256").update(EXPECTED, "utf8").digest("hex"));
    expect(await consentHash({ ...r, ledgerSecured: "yes" })).not.toBe(h);
    expect(await consentHash({ ...r, residence: "NG" })).not.toBe(h);
    expect(await consentHash({ ...r, at: "2026-12-06T09:30:00.001Z" })).not.toBe(h);
  });
});

describe("geo gate", () => {
  it("free tier is open everywhere by default", () => {
    for (const c of ISO_3166_ALPHA2) expect(geoGate(c, "free")).toEqual({ allowed: true });
  });

  it("paid tier is closed everywhere until counsel's opinions arrive", () => {
    for (const c of ISO_3166_ALPHA2) expect(geoGate(c, "paid").allowed).toBe(false);
    expect(geoGate("GB", "paid")).toEqual({
      allowed: false,
      reason: "not-open",
      message: DEFAULT_GEO_GATE.paid.closedReason,
    });
  });

  it("gives the Section 3.8 reason for Nigeria, the EU and the US", () => {
    const ng = geoGate("NG", "paid");
    expect(ng.allowed === false && ng.reason === "blocked" && ng.message).toContain("Nigeria");
    const de = geoGate("DE", "paid");
    expect(de.allowed === false && de.reason === "blocked" && de.message).toContain("European Union");
    const pr = geoGate("PR", "paid");
    expect(pr.allowed === false && pr.reason === "blocked" && pr.message).toContain("United States");
  });

  it("blocked wins over allowed once a country opens", () => {
    const opened: GeoGateConfig = {
      ...DEFAULT_GEO_GATE,
      paid: { ...DEFAULT_GEO_GATE.paid, allowed: ["GB", "NG"] },
    };
    expect(geoGate("GB", "paid", opened)).toEqual({ allowed: true });
    expect(geoGate("NG", "paid", opened).allowed).toBe(false);
    expect(geoGate("CH", "paid", opened).allowed).toBe(false);
  });

  it("refuses an undeclared or unknown country", () => {
    for (const c of ["", "UK", "xk", "constructor", "__proto__"]) {
      expect(geoGate(c, "free")).toMatchObject({ allowed: false, reason: "unknown-country" });
    }
  });
});

describe("recommendation gate (Section 3.8: no personalised recommendations for Nigeria)", () => {
  it("blocks Nigeria and cites the SEC Nigeria rules", () => {
    const ng = recommendationGate("NG");
    expect(ng).toMatchObject({ allowed: false, reason: "blocked" });
    expect(ng.allowed === false && ng.message).toContain("Nigeria");
    expect(ng.allowed === false && ng.message).toContain("Rule 4(11)");
  });

  it("is open everywhere else, including the paid-tier exclusions", () => {
    for (const c of ISO_3166_ALPHA2.filter((x) => x !== "NG")) {
      expect(recommendationGate(c)).toEqual({ allowed: true });
    }
    expect(recommendationGate("DE")).toEqual({ allowed: true });
    expect(recommendationGate("US")).toEqual({ allowed: true });
  });

  it("refuses an unknown country and leaves geoGate unchanged", () => {
    expect(recommendationGate("XK")).toMatchObject({ allowed: false, reason: "unknown-country" });
    expect(geoGate("NG", "free")).toEqual({ allowed: true });
  });
});

describe("ledger identity choice", () => {
  const base = {
    accountId: "0.0.10223690",
    disclosures: disclosuresFor("free").map((d) => d.id),
    residence: "DE",
    tier: "free" as const,
    ledgerSecured: "no" as const,
    at: new Date("2026-12-06T10:00:00.000Z"),
  };

  it("records the holder's choice and changes the hash", async () => {
    const without = createConsentRecord(base);
    const code = createConsentRecord({ ...base, ledgerIdentity: "code" });
    expect(code.ledgerIdentity).toBe("code");
    expect("ledgerIdentity" in without).toBe(false);
    expect(await consentHash(code)).not.toBe(await consentHash(without));
  });

  it("keeps the hash of a record made before the choice existed", () => {
    expect(canonicalConsentJson(createConsentRecord(base))).not.toContain("ledgerIdentity");
  });

  it("rejects an unknown choice", () => {
    expect(() =>
      ConsentRecordSchema.parse({ ...createConsentRecord(base), ledgerIdentity: "anonymous" }),
    ).toThrow();
  });

  it("says plainly that a code is not full anonymity", () => {
    expect(LEDGER_CODE_DISCLOSURE).toContain("not full anonymity");
  });
});
