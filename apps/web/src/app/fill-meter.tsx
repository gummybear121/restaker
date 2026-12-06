import type { CSSProperties } from "react";
import { percentBps } from "../lib/format.ts";

/** 200% of the cap, in basis points: the right end of every fill scale. */
const SCALE_BPS = 20_000n;

/**
 * Where a fill sits on the 0–200% scale, as a CSS percentage. Fill is a ratio in basis points, not
 * money; the division stays in bigint (hundredths of a percent) and never rounds a displayed number.
 */
export function scalePosition(fillBps: string): string {
  const b = BigInt(fillBps);
  const clamped = b < 0n ? 0n : b > SCALE_BPS ? SCALE_BPS : b;
  const hundredths = (clamped * 10_000n) / SCALE_BPS;
  return `${hundredths / 100n}.${(hundredths % 100n).toString().padStart(2, "0")}%`;
}

/** The fill figure with its meter. The meter is drawn only; the figure beside it is the reading. */
export function Fill({ bps }: { bps: string }) {
  const over = BigInt(bps) > 10_000n;
  return (
    <span className="fill">
      <span className={over ? "meter over" : "meter"} aria-hidden="true">
        <span style={{ "--fill": scalePosition(bps) } as CSSProperties} />
      </span>
      <span className="fill-figure">{percentBps(bps)}</span>
    </span>
  );
}
