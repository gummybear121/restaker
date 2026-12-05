/**
 * The small part of java.math.BigDecimal that the consensus node's reward-rate code uses.
 *
 * A Dec is `unscaled × 10^-scale`. Multiplication and subtraction are exact (as in Java
 * without a MathContext). Division of non-negative integers rounds DOWN to a fixed number
 * of significant digits, matching `divide(x, new MathContext(8, RoundingMode.DOWN))`.
 */
export interface Dec {
  readonly unscaled: bigint;
  readonly scale: number;
}

export const ONE: Dec = { unscaled: 1n, scale: 0 };

export function dec(n: bigint): Dec {
  return { unscaled: n, scale: 0 };
}

function pow10(n: number): bigint {
  return 10n ** BigInt(n);
}

function rescale(a: Dec, scale: number): bigint {
  if (scale < a.scale) throw new RangeError("rescale would lose digits");
  return a.unscaled * pow10(scale - a.scale);
}

export function mul(a: Dec, b: Dec): Dec {
  return { unscaled: a.unscaled * b.unscaled, scale: a.scale + b.scale };
}

export function sub(a: Dec, b: Dec): Dec {
  const scale = Math.max(a.scale, b.scale);
  return { unscaled: rescale(a, scale) - rescale(b, scale), scale };
}

export function cmp(a: Dec, b: Dec): -1 | 0 | 1 {
  const scale = Math.max(a.scale, b.scale, 0);
  const x = rescale(a, scale);
  const y = rescale(b, scale);
  return x < y ? -1 : x > y ? 1 : 0;
}

/**
 * p / q rounded toward zero to `precision` significant digits. Requires p >= 0, q > 0.
 * The value equals Java's `BigDecimal.valueOf(p).divide(BigDecimal.valueOf(q), new MathContext(precision, DOWN))`.
 */
export function divideDown(p: bigint, q: bigint, precision = 8): Dec {
  if (q <= 0n) throw new RangeError("divisor must be positive");
  if (p < 0n) throw new RangeError("dividend must be non-negative");
  if (p === 0n) return { unscaled: 0n, scale: 0 };
  const lo = pow10(precision - 1);
  const hi = pow10(precision);
  let k = precision - (p.toString().length - q.toString().length);
  for (;;) {
    const m = k >= 0 ? (p * pow10(k)) / q : p / (q * pow10(-k));
    if (m >= hi) k -= 1;
    else if (m < lo) k += 1;
    else return { unscaled: m, scale: k };
  }
}

/** Truncates toward zero to an integer, like BigDecimal.longValue() for in-range values. */
export function truncate(a: Dec): bigint {
  return a.scale >= 0 ? a.unscaled / pow10(a.scale) : a.unscaled * pow10(-a.scale);
}

/** Parses "0.725", "2.5", "1.2345678E+11". For tests and fixtures. */
export function parseDec(s: string): Dec {
  const m = /^(-?)(\d+)(?:\.(\d+))?(?:E([+-]\d+))?$/i.exec(s);
  if (!m) throw new Error(`not a decimal: ${s}`);
  const [, sign = "", int = "", frac = "", exp = "0"] = m;
  const unscaled = BigInt(`${sign}${int}${frac}`);
  return { unscaled, scale: frac.length - Number(exp) };
}

/** Plain decimal text without trailing zeros or exponent: "1", "0.88235294", "-2.5". Lossless. */
export function formatDec(a: Dec): string {
  if (a.scale <= 0) return (a.unscaled * pow10(-a.scale)).toString();
  const neg = a.unscaled < 0n;
  const digits = (neg ? -a.unscaled : a.unscaled).toString().padStart(a.scale + 1, "0");
  const int = digits.slice(0, digits.length - a.scale);
  const frac = digits.slice(digits.length - a.scale).replace(/0+$/, "");
  return `${neg ? "-" : ""}${int}${frac ? `.${frac}` : ""}`;
}
