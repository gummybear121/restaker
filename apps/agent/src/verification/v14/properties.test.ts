import { describe, expect, it } from "vitest";
import {
  decodeConfigList,
  encodeConfigList,
  mergeSettings,
  missingSettings,
  v14Settings,
} from "./properties.ts";

describe("ServicesConfigurationList codec", () => {
  it("encodes one setting byte-exact", () => {
    // nameValue{ name:"a", value:"1" } → 0a 06 | 0a 01 'a' | 12 01 '1'
    expect([...encodeConfigList([{ name: "a", value: "1" }])]).toEqual([
      0x0a, 0x06, 0x0a, 0x01, 0x61, 0x12, 0x01, 0x31,
    ]);
  });

  it("round-trips, including long values that need multi-byte lengths", () => {
    const settings = [
      { name: "staking.periodMins", value: "1" },
      { name: "x", value: "y".repeat(300) },
      { name: "staking.maxStake", value: "100000000000" },
    ];
    expect(decodeConfigList(encodeConfigList(settings))).toEqual(settings);
  });

  it("decodes an empty file as no settings", () => {
    expect(decodeConfigList(new Uint8Array())).toEqual([]);
  });

  it("skips the data field and unknown varint fields", () => {
    // Setting{ name:"a", value:"1", data:0xff } then an unknown varint field 2 = 5 on the list
    const bytes = new Uint8Array([
      0x0a, 0x0b, 0x0a, 0x01, 0x61, 0x12, 0x01, 0x31, 0x1a, 0x01, 0xff, 0x20, 0x01, 0x10, 0x05,
    ]);
    expect(decodeConfigList(bytes)).toEqual([{ name: "a", value: "1" }]);
  });

  it("rejects truncated input", () => {
    expect(() => decodeConfigList(new Uint8Array([0x0a, 0x06, 0x0a]))).toThrow(/truncated/);
  });
});

describe("mergeSettings", () => {
  it("replaces in place, keeps others, appends new names", () => {
    const merged = mergeSettings(
      [
        { name: "a", value: "1" },
        { name: "staking.periodMins", value: "1440" },
        { name: "b", value: "2" },
      ],
      [
        { name: "staking.periodMins", value: "1" },
        { name: "staking.startThreshold", value: "0" },
      ],
    );
    expect(merged).toEqual([
      { name: "a", value: "1" },
      { name: "staking.periodMins", value: "1" },
      { name: "b", value: "2" },
      { name: "staking.startThreshold", value: "0" },
    ]);
  });

  it("drops duplicate names in the existing file, keeping the first", () => {
    expect(
      mergeSettings(
        [
          { name: "a", value: "1" },
          { name: "a", value: "2" },
        ],
        [],
      ),
    ).toEqual([{ name: "a", value: "1" }]);
  });
});

describe("v14Settings", () => {
  it("sets the four properties the test needs", () => {
    expect(
      v14Settings({ periodMins: 1, maxStake: 100_000_000_000n, rewardBalanceThreshold: 1_000_000_000n }),
    ).toEqual([
      { name: "staking.periodMins", value: "1" },
      { name: "staking.startThreshold", value: "0" },
      { name: "staking.maxStake", value: "100000000000" },
      { name: "staking.rewardBalanceThreshold", value: "1000000000" },
    ]);
  });

  it("rejects nonsense", () => {
    expect(() => v14Settings({ periodMins: 0, maxStake: 1n, rewardBalanceThreshold: 1n })).toThrow();
    expect(() => v14Settings({ periodMins: 1, maxStake: 0n, rewardBalanceThreshold: 1n })).toThrow();
  });

  it("missingSettings reports what the read-back lacks", () => {
    const wanted = v14Settings({ periodMins: 1, maxStake: 5n, rewardBalanceThreshold: 7n });
    const actual = [...wanted.slice(1), { name: "staking.periodMins", value: "1440" }];
    expect(missingSettings(actual, wanted)).toEqual([{ name: "staking.periodMins", value: "1" }]);
    expect(missingSettings(wanted, wanted)).toEqual([]);
  });
});
