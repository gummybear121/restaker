import { createHash } from "node:crypto";
import { proto } from "@hiero-ledger/proto";
import { FileId, PrivateKey } from "@hiero-ledger/sdk";
import { DEFAULT_STAKING_CONFIG } from "@restaker/core";
import { describe, expect, it, vi } from "vitest";
import {
  APPLICATION_PROPERTIES_FILE_ID,
  compareWithEngine,
  DEFAULT_MAX_QUERY_PAYMENT,
  effectiveStakingConfig,
  extractNetworkConfig,
  fileContentsQuery,
  NetworkConfigParseError,
  parseNetworkConfigFile,
  parseServicesConfigurationList,
  QueryCostExceededError,
  readNetworkConfigFile,
  sdkFileReader,
  settingsMap,
  type PaidFileReader,
} from "./network-config.ts";

/**
 * A synthetic but realistic 0.0.121: unrelated overrides mixed with the staking properties at the
 * engine's defaults (StakingConfig.java), and the scheduling, atomic-batch and hooks keys V9 records.
 * Replace with the real file bytes from the first V9 run (its evidence keeps them as base64).
 */
const SETTINGS: [string, string][] = [
  ["accounts.maxNumber", "20000000"],
  ["contracts.maxGasPerSec", "15000000"],
  ["ledger.transfers.maxLen", "10"],
  ["staking.fees.nodeRewardPercentage", "10"],
  ["staking.fees.stakingRewardPercentage", "10"],
  ["staking.isEnabled", "true"],
  ["staking.maxStake", "45000000000000000"],
  ["staking.maxStakeRewarded", "650000000000000000"],
  ["staking.minStake", "0"],
  ["staking.nodeMaxToMinStakeRatios", "0:4,1:4,2:4"],
  ["staking.perHbarRewardRate", "6849"],
  ["staking.periodMins", "1440"],
  ["staking.requireMinStakeToReward", "false"],
  ["staking.rewardBalanceThreshold", "8500000000000000"],
  ["staking.rewardHistory.numStoredPeriods", "365"],
  ["staking.startThreshold", "25000000000000000"],
  ["staking.sumOfConsensusWeights", "500"],
  [
    "scheduling.whitelist",
    "ConsensusSubmitMessage,CryptoTransfer,TokenMint,TokenBurn,CryptoApproveAllowance,CryptoUpdate",
  ],
  ["scheduling.maxExpirationFutureSeconds", "5356800"],
  ["scheduling.longTermEnabled", "true"],
  ["atomicBatch.isEnabled", "true"],
  ["atomicBatch.maxNumberOfTransactions", "50"],
  ["hooks.hooksEnabled", "false"],
  ["tokens.maxPerAccount", "0"],
];

const encode = (settings: proto.ISetting[]): Uint8Array =>
  proto.ServicesConfigurationList.encode({ nameValue: settings }).finish();

const FIXTURE = encode(SETTINGS.map(([name, value]) => ({ name, value })));
const concat = (...parts: (Uint8Array | number[])[]) => Uint8Array.from(parts.flatMap((p) => [...p]));

describe("parseServicesConfigurationList", () => {
  it("decodes what the proto package encodes, in file order", () => {
    expect(parseServicesConfigurationList(FIXTURE)).toEqual(
      SETTINGS.map(([name, value]) => ({ name, value })),
    );
  });

  it("agrees with the proto package's own decoder, including Setting.data and empty values", () => {
    const bytes = encode([
      { name: "a.b", value: "", data: Uint8Array.from([1, 2, 255]) },
      { name: "c", value: "ünïcode ✓" },
    ]);
    const theirs = proto.ServicesConfigurationList.decode(bytes).nameValue.map((s) => ({
      name: s.name,
      value: s.value ?? "",
      data: Buffer.from(s.data ?? []).toString("hex"),
    }));
    const ours = parseServicesConfigurationList(bytes).map((s) => ({
      name: s.name,
      value: s.value,
      data: s.dataHex ?? "",
    }));
    expect(ours).toEqual(theirs);
    expect(ours[0]).toEqual({ name: "a.b", value: "", data: "0102ff" });
  });

  it("reads an empty file as no settings", () => {
    expect(parseServicesConfigurationList(new Uint8Array())).toEqual([]);
  });

  it("skips unknown fields of every valid wire type, at both levels", () => {
    const setting = concat(proto.Setting.encode({ name: "x", value: "1" }).finish(), [0x20, 0x96, 0x01]);
    const bytes = concat(
      [0x10, 0x01], // field 2 varint
      [0x19, 1, 2, 3, 4, 5, 6, 7, 8], // field 3 fixed64
      [0x25, 1, 2, 3, 4], // field 4 fixed32
      [0x2a, 0x02, 0xaa, 0xbb], // field 5 bytes
      [0x0a, setting.length],
      setting,
    );
    expect(parseServicesConfigurationList(bytes)).toEqual([{ name: "x", value: "1" }]);
  });

  const malformed: [string, Uint8Array][] = [
    ["truncated file", FIXTURE.subarray(0, FIXTURE.length - 1)],
    ["truncated length", Uint8Array.from([0x0a])],
    ["nameValue with the varint wire type", Uint8Array.from([0x08, 0x01])],
    ["group wire type", Uint8Array.from([0x0b])],
    ["invalid wire type 7", Uint8Array.from([0x0f])],
    ["field number 0", Uint8Array.from([0x02, 0x00])],
    ["length past 32 bits", Uint8Array.from([0x0a, 0xff, 0xff, 0xff, 0xff, 0x7f])],
    ["varint longer than 10 bytes", Uint8Array.from([0x10, ...Array<number>(10).fill(0x80), 0x01])],
    ["setting without a name", concat([0x0a, 0x03], [0x12, 0x01, 0x31])],
    ["name that is not UTF-8", concat([0x0a, 0x04], [0x0a, 0x02, 0xc3, 0x28])],
    ["setting name with the varint wire type", concat([0x0a, 0x02], [0x08, 0x01])],
    ["properties text instead of protobuf", new TextEncoder().encode("staking.periodMins=1440\n")],
    ["JSON instead of protobuf", new TextEncoder().encode('{"staking.periodMins":"1440"}')],
  ];
  it.each(malformed)("rejects %s", (_label, bytes) => {
    expect(() => parseServicesConfigurationList(bytes)).toThrow(NetworkConfigParseError);
  });
});

describe("settingsMap", () => {
  it("keeps the last value of a repeated name and lists the repeats", () => {
    const m = settingsMap([
      { name: "b", value: "1" },
      { name: "a", value: "x", dataHex: "01" },
      { name: "b", value: "2" },
    ]);
    expect(m).toEqual({ settings: { a: "x", b: "2" }, duplicates: ["b"], data: { a: "01" } });
    expect(Object.keys(m.settings)).toEqual(["a", "b"]);
  });
});

describe("extractNetworkConfig", () => {
  it("types the V9 keys and keeps every staking, scheduling, atomicBatch and hooks setting raw", () => {
    const v = extractNetworkConfig(Object.fromEntries(SETTINGS));
    expect(v.staking).toEqual({
      ...DEFAULT_STAKING_CONFIG,
      isEnabled: true,
      feesNodeRewardPercentage: 10,
      feesStakingRewardPercentage: 10,
      sumOfConsensusWeights: 500,
    });
    expect(v.scheduling).toEqual({
      whitelist: [
        "ConsensusSubmitMessage",
        "CryptoTransfer",
        "TokenMint",
        "TokenBurn",
        "CryptoApproveAllowance",
        "CryptoUpdate",
      ],
      maxExpirationFutureSeconds: 5356800,
      longTermEnabled: true,
    });
    expect(v.atomicBatch).toEqual({ isEnabled: true, maxNumberOfTransactions: 50 });
    expect(v.hooks).toEqual({ hooksEnabled: false });
    expect(Object.keys(v.raw)).toHaveLength(20);
    expect(v.raw["staking.nodeMaxToMinStakeRatios"]).toBe("0:4,1:4,2:4");
    expect(v.raw["ledger.transfers.maxLen"]).toBeUndefined();
    expect(Object.keys(v.raw)).toEqual([...Object.keys(v.raw)].sort());
  });

  it("leaves properties the file does not override absent", () => {
    const v = extractNetworkConfig({ "staking.periodMins": "1440", "other.key": "1" });
    expect(v).toEqual({
      raw: { "staking.periodMins": "1440" },
      staking: { periodMins: 1440 },
      scheduling: {},
      atomicBatch: {},
      hooks: {},
    });
    expect("perHbarRewardRate" in v.staking).toBe(false);
  });

  it("keeps tinybar values exact above 2^53", () => {
    const v = extractNetworkConfig({ "staking.maxStakeRewarded": "9007199254740993" });
    expect(v.staking.maxStakeRewarded).toBe(9_007_199_254_740_993n);
  });

  it.each([
    ["staking.periodMins", "1440.5"],
    ["staking.periodMins", "9007199254740993"],
    ["staking.perHbarRewardRate", "6_849"],
    ["staking.maxStake", ""],
    ["hooks.hooksEnabled", "yes"],
    ["atomicBatch.maxNumberOfTransactions", "fifty"],
  ])("rejects %s = %j", (key, value) => {
    expect(() => extractNetworkConfig({ [key]: value })).toThrow(NetworkConfigParseError);
    expect(() => extractNetworkConfig({ [key]: value })).toThrow(key);
  });
});

describe("parseNetworkConfigFile", () => {
  it("hashes the exact bytes and parses every setting", () => {
    const p = parseNetworkConfigFile(FIXTURE);
    expect(p.sha256).toBe(createHash("sha256").update(FIXTURE).digest("hex"));
    expect(p.settingCount).toBe(SETTINGS.length);
    expect(p.settings["accounts.maxNumber"]).toBe("20000000");
    expect(p.duplicates).toEqual([]);
    expect(p.values.staking.perHbarRewardRate).toBe(6849n);
  });
});

describe("compareWithEngine", () => {
  it("is equal when the file's staking values match the engine defaults", () => {
    const c = compareWithEngine(parseNetworkConfigFile(FIXTURE).values, DEFAULT_STAKING_CONFIG);
    expect(c.equal).toBe(true);
    expect(c.differences).toEqual([]);
    expect(c.notOverridden).toEqual([]);
    expect(c.rows).toHaveLength(9);
    expect(c.rows.every((r) => r.status === "equal")).toBe(true);
  });

  it("lists every difference, with both values", () => {
    const settings = Object.fromEntries(SETTINGS);
    settings["staking.perHbarRewardRate"] = "5000";
    settings["staking.maxStake"] = "50000000000000000";
    settings["staking.requireMinStakeToReward"] = "true";
    const c = compareWithEngine(extractNetworkConfig(settings), DEFAULT_STAKING_CONFIG);
    expect(c.equal).toBe(false);
    expect(c.differences).toEqual([
      {
        field: "perHbarRewardRate",
        property: "staking.perHbarRewardRate",
        engine: "6849",
        network: "5000",
        status: "differs",
      },
      {
        field: "maxStake",
        property: "staking.maxStake",
        engine: "45000000000000000",
        network: "50000000000000000",
        status: "differs",
      },
      {
        field: "requireMinStakeToReward",
        property: "staking.requireMinStakeToReward",
        engine: "false",
        network: "true",
        status: "differs",
      },
    ]);
  });

  it("treats properties the file does not override as not-overridden, not as differences", () => {
    const c = compareWithEngine(extractNetworkConfig({ "staking.periodMins": "1" }), DEFAULT_STAKING_CONFIG);
    expect(c.differences.map((d) => d.field)).toEqual(["periodMins"]);
    expect(c.notOverridden).toHaveLength(8);
    expect(c.rows.find((r) => r.field === "minStake")).toMatchObject({
      network: null,
      status: "not-overridden",
    });
  });

  it("gives the config-driven fallback: engine values with the file's overrides applied", () => {
    const values = extractNetworkConfig({ "staking.perHbarRewardRate": "5000", "staking.periodMins": "1" });
    expect(effectiveStakingConfig(values, DEFAULT_STAKING_CONFIG)).toEqual({
      ...DEFAULT_STAKING_CONFIG,
      perHbarRewardRate: 5000n,
      periodMins: 1,
    });
  });
});

describe("the paid read", () => {
  it("builds a FileContentsQuery for 0.0.121", () => {
    const q = fileContentsQuery();
    expect(APPLICATION_PROPERTIES_FILE_ID).toBe("0.0.121");
    expect(q.fileId?.toString()).toBe(FileId.fromString("0.0.121").toString());
    expect(fileContentsQuery("0.0.122").fileId?.toString()).toBe("0.0.122");
  });

  const fakeReader = (quote: bigint) => {
    const contents = vi.fn(async (_fileId: string, _payment: bigint) => ({
      bytes: FIXTURE,
      paymentTx: "0.0.9999-1796428800-000000000",
    }));
    const reader: PaidFileReader = { cost: vi.fn(async () => quote), contents, close: () => undefined };
    return { reader, contents };
  };

  it("pays exactly the quoted cost", async () => {
    const { reader, contents } = fakeReader(123_456n);
    const r = await readNetworkConfigFile(reader);
    expect(contents).toHaveBeenCalledWith("0.0.121", 123_456n);
    expect(r).toEqual({
      fileId: "0.0.121",
      payment: 123_456n,
      paymentTx: "0.0.9999-1796428800-000000000",
      bytes: FIXTURE,
    });
  });

  it("refuses a quote above the limit without paying", async () => {
    const { reader, contents } = fakeReader(DEFAULT_MAX_QUERY_PAYMENT + 1n);
    await expect(readNetworkConfigFile(reader)).rejects.toThrow(QueryCostExceededError);
    const second = fakeReader(1_001n);
    await expect(readNetworkConfigFile(second.reader, { maxPayment: 1_000n })).rejects.toThrow(
      QueryCostExceededError,
    );
    expect(contents).not.toHaveBeenCalled();
    expect(second.contents).not.toHaveBeenCalled();
  });

  it("refuses a non-positive quote", async () => {
    const { reader, contents } = fakeReader(0n);
    await expect(readNetworkConfigFile(reader)).rejects.toThrow(/non-positive/);
    expect(contents).not.toHaveBeenCalled();
  });

  it("wires an SDK reader to a signer callback without touching the network", () => {
    const key = PrivateKey.generateED25519();
    const sign = vi.fn(async (body: Uint8Array) => key.sign(body));
    const reader = sdkFileReader({
      network: "mainnet",
      accountId: "0.0.9999",
      operator: { publicKey: key.publicKey.toStringDer(), sign },
      nodeAccountIds: ["0.0.3"],
    });
    reader.close();
    expect(sign).not.toHaveBeenCalled();
  });
});
