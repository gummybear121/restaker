import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  base58Encode,
  HCS11_CAPABILITY,
  hcs11AccountMemo,
  Hcs11AgentProfileSchema,
  hederaCaip10,
  RESTAKER_CAPABILITIES,
  restakerHcs11Profile,
  uaidAid,
  uaidAidCanonicalJson,
  uaidFromDid,
  UaidSchema,
  wellKnownRestaker,
  WellKnownRestakerSchema,
  wellKnownUrl,
} from "./identity.ts";
import { ALGO_VERSION } from "./ledger/build.ts";

// Test-only IDs. They name no real Restaker account or topic: those do not exist yet and are always inputs.
const ACCOUNT = "0.0.123456";
const LEDGER = "0.0.200001";
const PROFILE_TOPIC = "0.0.300001";
const UAID = "uaid:did:zK3Y_0.0.12345;uid=0.0.123456;proto=hcs-10;nativeId=hedera:testnet:0.0.123456";

/** Independent base58 oracle: BigInt division, Bitcoin alphabet, one "1" per leading zero byte. */
function base58Oracle(bytes: Uint8Array): string {
  const alphabet = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
  let n = 0n;
  for (const b of bytes) n = n * 256n + BigInt(b);
  let out = "";
  while (n > 0n) {
    out = alphabet[Number(n % 58n)] + out;
    n /= 58n;
  }
  let zeros = 0;
  while (zeros < bytes.length && bytes[zeros] === 0) zeros++;
  return "1".repeat(zeros) + out;
}

describe("base58Encode", () => {
  it("matches the SDK's own test vectors", () => {
    expect(base58Encode(new Uint8Array([]))).toBe("");
    expect(base58Encode(new Uint8Array([0]))).toBe("1");
    expect(base58Encode(new Uint8Array([0, 0, 1]))).toBe("112");
    expect(base58Encode(new Uint8Array([1]))).toBe("2");
  });

  it("matches a BigInt oracle on hashes and edge bytes", () => {
    const cases = [
      new Uint8Array([0, 0, 0]),
      new Uint8Array([255, 255, 255, 255]),
      new Uint8Array([0, 58, 0, 1]),
      createHash("sha384").update("restaker").digest(),
      createHash("sha256").update("").digest(),
    ];
    for (const c of cases) expect(base58Encode(c)).toBe(base58Oracle(c));
  });
});

describe("HCS-14 UAID", () => {
  it("builds the CAIP-10 nativeId and rejects non-canonical accounts", () => {
    expect(hederaCaip10("mainnet", ACCOUNT)).toBe("hedera:mainnet:0.0.123456");
    expect(() => hederaCaip10("mainnet", "0.0.0123")).toThrow();
    expect(() => hederaCaip10("mainnet", "0x00000000000000000000000000000000000004d2")).toThrow();
    // @ts-expect-error previewnet is not a Restaker network
    expect(() => hederaCaip10("previewnet", ACCOUNT)).toThrow();
  });

  it("uaidFromDid reproduces the SDK 0.1.192 test vectors", () => {
    expect(
      uaidFromDid("did:key:z6MkhaXgBZDvotDkL5257faiztiGiC2QtKLGpbnnEGta2doK", {
        proto: "hcs-10",
        nativeId: "hedera:testnet:0.0.999",
        uid: "0",
      }),
    ).toBe(
      "uaid:did:z6MkhaXgBZDvotDkL5257faiztiGiC2QtKLGpbnnEGta2doK;uid=0;proto=hcs-10;nativeId=hedera:testnet:0.0.999",
    );
    expect(uaidFromDid("did:web:example.com:agents:alice")).toBe("uaid:did:example.com:agents:alice");
    expect(uaidFromDid("did:hedera:testnet:zK3Y_0.0.12345", { proto: "hcs-10" })).toBe(
      "uaid:did:zK3Y_0.0.12345;proto=hcs-10",
    );
  });

  it("uaidFromDid cuts a did:hedera id at ';' and carries the full DID in src", () => {
    const did = "did:hedera:testnet:zABC123;hedera:testnet:fid=0.0.1;tid=0.0.2#frag";
    const uaid = uaidFromDid(did, { proto: "hcs-10", uid: "0" });
    const src = `z${base58Oracle(new TextEncoder().encode(did))}`;
    expect(uaid).toBe(`uaid:did:zABC123;uid=0;proto=hcs-10;src=${src}`);
    expect(UaidSchema.safeParse(uaid).success).toBe(true);
  });

  it("uaidFromDid writes params in the SDK order whatever the input order", () => {
    expect(
      uaidFromDid("did:hedera:mainnet:zKey_0.0.5", {
        domain: "restaker.example",
        nativeId: "hedera:mainnet:0.0.123456",
        proto: "hcs-10",
        uid: "0.0.123456",
      }),
    ).toBe(
      "uaid:did:zKey_0.0.5;uid=0.0.123456;proto=hcs-10;nativeId=hedera:mainnet:0.0.123456;domain=restaker.example",
    );
    expect(() => uaidFromDid("not-a-did")).toThrow();
    expect(() => uaidFromDid("did:web:x", { uid: "a;b" })).toThrow();
  });

  it("canonical JSON follows the SDK key order and normalisation", () => {
    const json = uaidAidCanonicalJson({
      registry: " HASHGRAPH-ONLINE ",
      name: "  Support Agent  ",
      version: "1.0.0",
      protocol: "HCS-10",
      nativeId: " hedera:testnet:0.0.123456 ",
      skills: [17, 0],
    });
    expect(json).toBe(
      '{"skills":[0,17],"name":"Support Agent","nativeId":"hedera:testnet:0.0.123456",' +
        '"protocol":"hcs-10","registry":"hashgraph-online","version":"1.0.0"}',
    );
  });

  it("canonical JSON refuses an hcs-10 nativeId that is not CAIP-10", () => {
    expect(() =>
      uaidAidCanonicalJson({
        registry: "hol",
        name: "Restaker",
        version: "1.0.0",
        protocol: "hcs-10",
        nativeId: ACCOUNT,
        skills: [],
      }),
    ).toThrow(/CAIP-10/);
  });

  it("uaidAid is base58(sha384(canonical JSON)) with the SDK default params, and is deterministic", async () => {
    const data = {
      registry: "hashgraph-online",
      name: "Support Agent",
      version: "1.0.0",
      protocol: "hcs-10",
      nativeId: "hedera:testnet:0.0.123456",
      skills: [0, 17],
    };
    const hash = createHash("sha384").update(uaidAidCanonicalJson(data), "utf8").digest();
    const expected = `uaid:aid:${base58Oracle(hash)};uid=0;registry=hashgraph-online;nativeId=hedera:testnet:0.0.123456`;
    expect(await uaidAid(data)).toBe(expected);
    expect(await uaidAid({ ...data, skills: [17, 0], registry: "HASHGRAPH-ONLINE" })).toBe(expected);
    expect(await uaidAid({ ...data, version: "1.0.1" })).not.toBe(expected);
    expect(UaidSchema.safeParse(expected).success).toBe(true);
  });

  it("uaidAid keeps caller params and only fills the missing defaults", async () => {
    const data = {
      registry: "hol",
      name: "Restaker",
      version: ALGO_VERSION,
      protocol: "hcs-10",
      nativeId: hederaCaip10("mainnet", ACCOUNT),
      skills: [],
    };
    const uaid = await uaidAid(data, { uid: `${LEDGER}@${ACCOUNT}`, proto: "hcs-10" });
    expect(uaid).toMatch(
      /^uaid:aid:[1-9A-HJ-NP-Za-km-z]+;uid=0\.0\.200001@0\.0\.123456;registry=hol;proto=hcs-10;nativeId=hedera:mainnet:0\.0\.123456$/,
    );
  });

  it("UaidSchema accepts both targets and rejects other strings", () => {
    expect(UaidSchema.safeParse(UAID).success).toBe(true);
    expect(UaidSchema.safeParse("uaid:aid:abc").success).toBe(true);
    expect(UaidSchema.safeParse("did:hedera:mainnet:abc").success).toBe(false);
    expect(UaidSchema.safeParse("uaid:xyz:abc").success).toBe(false);
    expect(UaidSchema.safeParse("uaid:aid:abc;uid").success).toBe(false);
  });
});

describe("HCS-11 profile", () => {
  const input = {
    network: "mainnet" as const,
    uaid: UAID,
    ledgerTopicId: LEDGER,
    websiteUrl: "https://restaker.example/",
    termsUrl: "https://restaker.example/terms",
  };

  it("builds the AI-agent profile with only stable facts", () => {
    const p = restakerHcs11Profile(input);
    expect(p).toEqual({
      version: "1.0",
      type: 1,
      display_name: "Restaker",
      uaid: UAID,
      alias: "restaker",
      bio: expect.stringContaining("Non-custodial"),
      properties: {
        website: "https://restaker.example/",
        terms: "https://restaker.example/terms",
        wellKnown: "https://restaker.example/.well-known/restaker.json",
        network: "hedera:mainnet",
        ledgerTopicId: LEDGER,
      },
      aiAgent: { type: 1, capabilities: [10, 18], model: ALGO_VERSION },
    });
    expect(Hcs11AgentProfileSchema.parse(p)).toEqual(p);
    expect(RESTAKER_CAPABILITIES).toEqual([
      HCS11_CAPABILITY.TRANSACTION_ANALYTICS,
      HCS11_CAPABILITY.WORKFLOW_AUTOMATION,
    ]);
  });

  it("adds optional fields only when given", () => {
    const p = restakerHcs11Profile({
      ...input,
      profileImage: `hcs://1/${PROFILE_TOPIC}`,
      socials: [{ platform: "github", handle: "restaker" }],
      creator: "Restaker",
      capabilities: [18, 9],
    });
    expect(p.profileImage).toBe("hcs://1/0.0.300001");
    expect(p.socials).toEqual([{ platform: "github", handle: "restaker" }]);
    expect(p.aiAgent).toEqual({ type: 1, capabilities: [9, 18], model: ALGO_VERSION, creator: "Restaker" });
    expect("socials" in restakerHcs11Profile(input)).toBe(false);
  });

  it("rejects missing or invented-looking inputs", () => {
    // @ts-expect-error uaid is required by HCS-11
    expect(() => restakerHcs11Profile({ ...input, uaid: undefined })).toThrow();
    expect(() => restakerHcs11Profile({ ...input, ledgerTopicId: "0.0.0" })).toThrow();
    expect(() => restakerHcs11Profile({ ...input, websiteUrl: "http://restaker.example" })).toThrow();
    expect(() => restakerHcs11Profile({ ...input, profileImage: "hcs://3/0.0.5" })).toThrow();
    expect(() => restakerHcs11Profile({ ...input, capabilities: [19] })).toThrow();
    expect(() => restakerHcs11Profile({ ...input, capabilities: [] })).toThrow();
    // @ts-expect-error unknown keys are refused, not stripped
    expect(() => restakerHcs11Profile({ ...input, inboundTopicId: "0.0.5" })).toThrow();
  });

  it("writes the account memo that points to the profile", () => {
    expect(hcs11AccountMemo(PROFILE_TOPIC)).toBe("hcs-11:hcs://1/0.0.300001");
    expect(() => hcs11AccountMemo("hcs://1/0.0.300001")).toThrow();
  });

  it("puts /.well-known at the origin root", () => {
    expect(wellKnownUrl("https://restaker.example")).toBe(
      "https://restaker.example/.well-known/restaker.json",
    );
    expect(wellKnownUrl("https://restaker.example/app/")).toBe(
      "https://restaker.example/.well-known/restaker.json",
    );
  });
});

describe("/.well-known/restaker.json", () => {
  const input = {
    network: "mainnet" as const,
    agentAccountId: ACCOUNT,
    ledgerTopicId: LEDGER,
    termsUrl: "https://restaker.example/terms",
    hcs11ProfileTopicId: PROFILE_TOPIC,
    uaid: UAID,
  };

  it("builds the document with the build's algorithm version", () => {
    expect(wellKnownRestaker(input)).toEqual({
      v: 1,
      name: "Restaker",
      network: "hedera:mainnet",
      agentAccountId: ACCOUNT,
      ledgerTopicId: LEDGER,
      algoVersion: ALGO_VERSION,
      termsUrl: "https://restaker.example/terms",
      hcs11ProfileTopicId: PROFILE_TOPIC,
      hcs11ProfileHrl: "hcs://1/0.0.300001",
      uaid: UAID,
    });
  });

  it("keeps not-yet-existing values as explicit nulls (the fallback before or without the broker)", () => {
    const doc = wellKnownRestaker({ ...input, hcs11ProfileTopicId: null, uaid: null, network: "testnet" });
    expect(doc.hcs11ProfileTopicId).toBeNull();
    expect(doc.hcs11ProfileHrl).toBeNull();
    expect(doc.uaid).toBeNull();
    expect(doc.network).toBe("hedera:testnet");
    expect(WellKnownRestakerSchema.parse(JSON.parse(JSON.stringify(doc)))).toEqual(doc);
  });

  it("requires every on-chain value to be passed, never defaulted", () => {
    const noProfile: Partial<typeof input> = { ...input };
    delete noProfile.hcs11ProfileTopicId;
    // @ts-expect-error the profile topic must be given (null if not inscribed)
    expect(() => wellKnownRestaker(noProfile)).toThrow();
    expect(() => wellKnownRestaker({ ...input, agentAccountId: "" })).toThrow();
    expect(() => wellKnownRestaker({ ...input, termsUrl: "ftp://restaker.example/terms" })).toThrow();
    expect(wellKnownRestaker({ ...input, algoVersion: "wf-v1.0.1" }).algoVersion).toBe("wf-v1.0.1");
  });
});
