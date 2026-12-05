import { describe, expect, it } from "vitest";
import { parseMirrorJson, stringifyMirrorJson } from "./json.ts";

describe("parseMirrorJson", () => {
  it("keeps tinybar amounts above 2^53 exact", () => {
    // stake_total from mainnet /network/stake on 2026-12-05, and a value that a double cannot hold
    const v = parseMirrorJson('{"stake_total":1349061659100000000,"x":9007199254740993}') as Record<
      string,
      unknown
    >;
    expect(v["stake_total"]).toBe(1349061659100000000n);
    expect(v["x"]).toBe(9007199254740993n);
  });

  it("leaves fractions as numbers and strings untouched", () => {
    const v = parseMirrorJson('{"f":0.1,"e":1e3,"s":"0.0.3","n":null,"a":[1,2]}') as Record<string, unknown>;
    expect(v["f"]).toBe(0.1);
    expect(v["e"]).toBe(1000);
    expect(v["s"]).toBe("0.0.3");
    expect(v["n"]).toBeNull();
    expect(v["a"]).toEqual([1n, 2n]);
  });

  it("handles negative integers", () => {
    expect(parseMirrorJson("-42")).toBe(-42n);
  });
});

describe("stringifyMirrorJson", () => {
  it("round-trips bigints losslessly", () => {
    const value = { a: 9007199254740993n, b: [1n, -2n], c: "x", d: 0.5 };
    expect(stringifyMirrorJson(value)).toBe('{"a":9007199254740993,"b":[1,-2],"c":"x","d":0.5}');
    expect(parseMirrorJson(stringifyMirrorJson(value))).toEqual(value);
  });
});
