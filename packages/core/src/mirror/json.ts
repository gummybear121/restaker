/**
 * Lossless JSON for mirror-node responses.
 *
 * Mirror amounts are tinybar and routinely exceed Number.MAX_SAFE_INTEGER
 * (stake_total is about 1.35e18), so plain JSON.parse silently corrupts them.
 * This parser turns every integer literal into a bigint using the reviver's
 * source-text access (Node >= 21). Non-integer numbers (fee fractions) stay numbers.
 */

type Reviver = (this: unknown, key: string, value: unknown, context?: { source?: string }) => unknown;

const INTEGER = /^-?\d+$/;

const reviveIntegers: Reviver = (_key, value, context) => {
  if (typeof value !== "number") return value;
  const source = context?.source;
  if (source === undefined) {
    throw new Error("JSON.parse source-text access is unavailable; Node >= 21 is required");
  }
  return INTEGER.test(source) ? BigInt(source) : value;
};

export function parseMirrorJson(text: string): unknown {
  return JSON.parse(text, reviveIntegers as (this: unknown, key: string, value: unknown) => unknown);
}

/** JSON.stringify that writes bigints as bare integer literals, so output re-parses losslessly. */
export function stringifyMirrorJson(value: unknown): string {
  const marker = "__bigint__";
  const json = JSON.stringify(value, (_k, v: unknown) => (typeof v === "bigint" ? `${marker}${v}` : v));
  return json.replace(new RegExp(`"${marker}(-?\\d+)"`, "g"), "$1");
}
