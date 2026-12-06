import { ALGO_VERSION, WellKnownRestakerSchema } from "@restaker/core";
import { describe, expect, it } from "vitest";
import { WELL_KNOWN_ENV, wellKnownFromEnv } from "./well-known.ts";

const UAID = "uaid:did:zKey_0.0.5;uid=0.0.123456;proto=hcs-10;nativeId=hedera:mainnet:0.0.123456";
const FULL = {
  RESTAKER_AGENT_ACCOUNT: "0.0.123456",
  RESTAKER_LEDGER_TOPIC: "0.0.200001",
  RESTAKER_TERMS_URL: "https://restaker.example/terms",
  RESTAKER_HCS11_TOPIC: "0.0.300001",
  RESTAKER_UAID: UAID,
};
const REQUIRED = [
  WELL_KNOWN_ENV.agentAccountId,
  WELL_KNOWN_ENV.ledgerTopicId,
  WELL_KNOWN_ENV.termsUrl,
] as const;

describe("/.well-known/restaker.json from the environment", () => {
  it("builds the mainnet document from the variables", () => {
    expect(wellKnownFromEnv(FULL)).toEqual({
      v: 1,
      name: "Restaker",
      network: "hedera:mainnet",
      agentAccountId: "0.0.123456",
      ledgerTopicId: "0.0.200001",
      algoVersion: ALGO_VERSION,
      termsUrl: "https://restaker.example/terms",
      hcs11ProfileTopicId: "0.0.300001",
      hcs11ProfileHrl: "hcs://1/0.0.300001",
      uaid: UAID,
    });
  });

  it("is always mainnet, whatever the API's RESTAKER_NETWORK says", () => {
    expect(wellKnownFromEnv({ ...FULL, RESTAKER_NETWORK: "testnet" })?.network).toBe("hedera:mainnet");
  });

  it("serves explicit nulls while the profile and UAID do not exist (unset, empty or 'none')", () => {
    for (const absent of [undefined, "", "  ", "none"]) {
      const doc = wellKnownFromEnv({ ...FULL, RESTAKER_HCS11_TOPIC: absent, RESTAKER_UAID: absent });
      expect(doc).not.toBeNull();
      expect(doc?.hcs11ProfileTopicId).toBeNull();
      expect(doc?.hcs11ProfileHrl).toBeNull();
      expect(doc?.uaid).toBeNull();
      expect(WellKnownRestakerSchema.parse(JSON.parse(JSON.stringify(doc)))).toEqual(doc);
    }
  });

  it("trims surrounding whitespace", () => {
    expect(wellKnownFromEnv({ ...FULL, RESTAKER_AGENT_ACCOUNT: " 0.0.123456\n" })?.agentAccountId).toBe(
      "0.0.123456",
    );
  });

  it("returns null, never a placeholder, when a required value is unset or empty", () => {
    expect(wellKnownFromEnv({})).toBeNull();
    for (const name of REQUIRED) {
      expect(wellKnownFromEnv({ ...FULL, [name]: undefined })).toBeNull();
      expect(wellKnownFromEnv({ ...FULL, [name]: "" })).toBeNull();
      // "none" is only a spelling for the optional values.
      expect(wellKnownFromEnv({ ...FULL, [name]: "none" })).toBeNull();
    }
  });

  it("returns null when any value fails core's schema", () => {
    const bad: Record<string, string> = {
      RESTAKER_AGENT_ACCOUNT: "0.0.0123",
      RESTAKER_LEDGER_TOPIC: "0.0.x",
      RESTAKER_TERMS_URL: "http://restaker.example/terms",
      RESTAKER_HCS11_TOPIC: "hcs://1/0.0.300001",
      RESTAKER_UAID: "did:hedera:mainnet:abc",
    };
    for (const [name, value] of Object.entries(bad)) {
      expect(wellKnownFromEnv({ ...FULL, [name]: value })).toBeNull();
    }
    expect(wellKnownFromEnv({ ...FULL, RESTAKER_TERMS_URL: "javascript:alert(1)" })).toBeNull();
  });
});
