import { readFileSync } from "node:fs";
import {
  DEFAULT_FEE_TERMS,
  DEFAULT_STAKING_CONFIG,
  formatDec,
  moveEconomics,
  nodeRate,
  PAID_TIER_FLOOR_USD,
  PLAN_BASE_DRAIN_PER_DAY,
  PLAN_STRESS_DRAIN_PER_DAY,
  periodDate,
  periodOf,
  reserveFactor,
  SIGNING_CLOSES_SECOND_OF_DAY,
  TINYBARS_PER_HBAR,
  thresholdCrossing,
  WF_V1_PARAMS,
} from "@restaker/core";
import { describe, expect, it } from "vitest";
import { type Block, type Inline, inlineText, parseFaq, parseInline, safeHref } from "./faq.ts";
import { apr } from "./format.ts";

const FAQ_MD = readFileSync(new URL("../../../../docs/support/faq.md", import.meta.url), "utf8");

describe("faq Markdown reader", () => {
  it("keeps only http(s) links and same-site paths", () => {
    expect(safeHref("https://hashscan.io/mainnet")).toBe("https://hashscan.io/mainnet");
    expect(safeHref("http://example.com")).toBe("http://example.com");
    expect(safeHref("/method")).toBe("/method");
    expect(safeHref("/faq#how-is-the-fee-computed")).toBe("/faq#how-is-the-fee-computed");
    for (const bad of [
      "javascript:alert(1)",
      "JavaScript:alert(1)",
      "data:text/html,x",
      "//evil.example",
      "/\\evil.example",
      "mailto:a@b.c",
      "#top",
      "method",
      "https://",
    ]) {
      expect(safeHref(bad), bad).toBeNull();
    }
  });

  it("reads inline code, strong and links; an unsafe link becomes its text", () => {
    expect(parseInline("a `x*y` **b `c`** [d](/method) [e](javascript:void) f")).toEqual<Inline[]>([
      { kind: "text", text: "a " },
      { kind: "code", text: "x*y" },
      { kind: "text", text: " " },
      {
        kind: "strong",
        children: [
          { kind: "text", text: "b " },
          { kind: "code", text: "c" },
        ],
      },
      { kind: "text", text: " " },
      { kind: "link", href: "/method", children: [{ kind: "text", text: "d" }] },
      { kind: "text", text: " " },
      { kind: "text", text: "e" },
      { kind: "text", text: " f" },
    ]);
  });

  it("leaves unmatched markers as text", () => {
    expect(parseInline("b(2−b) ** 2 and `open and [x](")).toEqual([
      { kind: "text", text: "b(2−b) ** 2 and `open and [x](" },
    ]);
  });

  it("reads every block kind the FAQ uses", () => {
    const md = [
      "# Title",
      "",
      "One line",
      "and the next.",
      "1. first",
      "2. second",
      "   continued",
      "",
      "- a",
      "  more a",
      "- b",
      "",
      "> quoted **text**",
      "",
      "| H1 | H2 |",
      "| -- | -- |",
      "| a  | `b` |",
      "",
      "```",
      "https://x/<id>",
      "```",
      "## Title",
    ].join("\n");
    expect(parseFaq(md)).toEqual<Block[]>([
      { kind: "heading", level: 1, id: "title", content: [{ kind: "text", text: "Title" }] },
      { kind: "paragraph", content: [{ kind: "text", text: "One line and the next." }] },
      {
        kind: "list",
        ordered: true,
        start: 1,
        items: [[{ kind: "text", text: "first" }], [{ kind: "text", text: "second continued" }]],
      },
      {
        kind: "list",
        ordered: false,
        start: 1,
        items: [[{ kind: "text", text: "a more a" }], [{ kind: "text", text: "b" }]],
      },
      {
        kind: "quote",
        content: [
          { kind: "text", text: "quoted " },
          { kind: "strong", children: [{ kind: "text", text: "text" }] },
        ],
      },
      {
        kind: "table",
        head: [[{ kind: "text", text: "H1" }], [{ kind: "text", text: "H2" }]],
        rows: [[[{ kind: "text", text: "a" }], [{ kind: "code", text: "b" }]]],
      },
      { kind: "code", text: "https://x/<id>" },
      { kind: "heading", level: 2, id: "title-2", content: [{ kind: "text", text: "Title" }] },
    ]);
  });
});

describe("docs/support/faq.md as the /faq page", () => {
  const blocks = parseFaq(FAQ_MD);

  it("has the four questions of build plan Phase 3 G1, in order", () => {
    const h2 = blocks.flatMap((b) => (b.kind === "heading" && b.level === 2 ? [b] : []));
    expect(h2.map((h) => h.id)).toEqual([
      "why-does-the-day-i-switch-nodes-earn-nothing",
      "why-can-my-reward-rate-fall",
      "how-is-the-fee-computed",
      "how-do-i-revoke-the-allowance",
    ]);
    expect(blocks[0]).toMatchObject({ kind: "heading", level: 1 });
  });

  it("drops no words: the rendered text is the file's text without Markdown markers", () => {
    const words = (s: string): string[] => s.split(/\s+/).filter((w) => w !== "");
    const rendered = blocks
      .map((b) => {
        switch (b.kind) {
          case "heading":
          case "paragraph":
          case "quote":
            return inlineText(b.content);
          case "list":
            return b.items.map(inlineText).join(" ");
          case "code":
            return b.text;
          case "table":
            return [b.head, ...b.rows].map((r) => r.map(inlineText).join(" ")).join(" ");
        }
      })
      .join(" ");
    const source = FAQ_MD.replace(/^```.*$/gm, "")
      .replace(/^\s*#+\s|^\s*>\s?|^\s*-\s|^\s*\d+\.\s/gm, " ")
      .replace(/^\|[\s|-]+\|$/gm, "")
      .replace(/\*\*|`/g, "")
      .replace(/\|/g, " ");
    expect(words(rendered.replace(/\|/g, " "))).toEqual(words(source));
  });
});

/**
 * The FAQ's figures, checked against core so the page cannot drift from the code. A change to a core constant fails
 * here until docs/support/faq.md is updated. Dated snapshot figures (97.91M, 8.96B, 930.66M) and network fees in USD
 * are not in core and are not checked.
 */
describe("faq.md figures match core", () => {
  const text = FAQ_MD.replace(/\s+/g, " ");
  const HBAR = TINYBARS_PER_HBAR;
  const C = DEFAULT_STAKING_CONFIG;
  const pct = (bps: bigint): string => `${(Number(bps) / 100).toString()}%`;
  /** Tinybar as HBAR, rounded half up to `dp` decimals, thousands grouped. */
  const hbar = (t: bigint, dp: number): string => {
    const unit = 10n ** BigInt(8 - dp);
    const q = (t + unit / 2n) / unit;
    const whole = (q / 10n ** BigInt(dp)).toLocaleString("en-US");
    return dp === 0 ? whole : `${whole}.${(q % 10n ** BigInt(dp)).toString().padStart(dp, "0")}`;
  };
  const fee = (extra: bigint): bigint => (extra * DEFAULT_FEE_TERMS.feeBps) / 10_000n;

  it("fee terms (plan §3.2)", () => {
    expect(text).toContain(`**Rate:** ${pct(DEFAULT_FEE_TERMS.feeBps)} of the extra reward`);
    expect(DEFAULT_FEE_TERMS.horizonDays).toBe(365);
    expect(text).toContain("**How long:** 12 months after your move");
    expect(text).toContain(`The monthly fee is ${pct(DEFAULT_FEE_TERMS.feeBps)} of the sum`);
    expect(text).toContain(`at least $${formatDec(PAID_TIER_FLOOR_USD)} a year`);
  });

  it("move rule and signing cut-off (plan §3.3)", () => {
    expect(text).toContain(
      `only if ${WF_V1_PARAMS.horizonDays.toString()} days of extra reward are at least ` +
        `${WF_V1_PARAMS.minGainMultiple.toString()} times the lost day`,
    );
    expect(WF_V1_PARAMS.forfeitDays).toBe(1n);
    const hh = Math.floor(SIGNING_CLOSES_SECOND_OF_DAY / 3600);
    const mm = Math.floor((SIGNING_CLOSES_SECOND_OF_DAY % 3600) / 60);
    expect(text).toContain(`Sign before ${hh}:${mm.toString().padStart(2, "0")} UTC`);
  });

  it("network staking properties (plan §2.1)", () => {
    expect(text).toContain(`${C.perHbarRewardRate.toString()} tinybar per HBAR per day, 2.5% a year`);
    expect(apr(C.perHbarRewardRate.toString())).toBe("2.49%"); // 2.4999…%, which the FAQ rounds to 2.5%
    expect(C.maxStakeRewarded).toBe(6_500_000_000n * HBAR);
    expect(text).toContain("at most 6.5B HBAR is rewarded");
    expect(C.rewardBalanceThreshold).toBe(85_000_000n * HBAR);
    expect(text).toContain("below 85M HBAR");
    expect(C.maxStake).toBe(450_000_000n * HBAR);
    expect(text).toContain("full rate on up to 450M HBAR");
  });

  it("the HIP-782 table is b(2−b) (plan §7.7)", () => {
    const fall = (millions: bigint): string => {
      const f = reserveFactor(millions * 1_000_000n * HBAR);
      // 1 − b(2−b) in tenths of a percent, rounded half up.
      const one = 10n ** BigInt(f.scale);
      const tenths = ((one - f.unscaled) * 2000n + one) / (2n * one);
      const frac = tenths % 10n;
      return `${(tenths / 10n).toString()}${frac === 0n ? "" : `.${frac.toString()}`}%`;
    };
    expect(fall(85n)).toBe("0%");
    expect(text).toContain(`| 85M or more | ${fall(85n)} |`);
    expect(text).toContain(`| 75M | ${fall(75n)} |`);
    expect(text).toContain(`| 60M | ${fall(60n)} |`);
  });

  it("the reserve crossing dates (plan §2.5)", () => {
    const from = periodOf(Date.UTC(2026, 11, 5) / 1000);
    const at = (drain: bigint): string => {
      const c = thresholdCrossing(from, 97_910_000n * HBAR, drain);
      return c.crossingPeriod === null ? "never" : periodDate(c.crossingPeriod);
    };
    expect(text).toContain(`reaches 85M around ${at(PLAN_BASE_DRAIN_PER_DAY)}`);
    expect(text).toContain(`worse case it is around ${at(PLAN_STRESS_DRAIN_PER_DAY)}`);
  });

  it("the 0.0.23 example rate and its APR (plan §2.1)", () => {
    const R = 4967n;
    expect(apr(R.toString())).toBe("1.81%");
    expect(text).toContain("4967 tinybar per HBAR per day, about 1.81% a year");
    const r23 = nodeRate({ networkRate: R, stakeRewardStart: 930_660_000n * HBAR, maxStake: C.maxStake });
    expect(text).toContain(`4967 × 450 ÷ 930.66 = ${r23.toString()} instead of 4967`);
  });

  it("worked fee examples (plan §7.4 and computed)", () => {
    // Example 1: 100,000 HBAR on a removed node.
    const e1 = moveEconomics(100_000n * HBAR, 0n, 4967n);
    expect(e1.forfeit).toBe(0n);
    expect(text).toContain(`100,000 × 4967 tinybar = ${hbar(e1.dailyGain, 3)} HBAR`);
    expect(text).toContain(
      `Extra per year: about ${hbar(e1.dailyGain * 365n, 0)} HBAR. Fee per year: about ${hbar(fee(e1.dailyGain * 365n), 0)} HBAR`,
    );
    expect(text).toContain(
      `A 30-day month: ${hbar(e1.dailyGain * 30n, 2)} HBAR extra, so a fee of ${hbar(fee(e1.dailyGain * 30n), 2)} HBAR`,
    );

    // Example 2: 1,000,000 HBAR on 0.0.23.
    const e2 = moveEconomics(1_000_000n * HBAR, 2401n, 4967n);
    expect(text).toContain(`Gap: 4967 − 2401 = ${(4967n - 2401n).toString()} tinybar`);
    expect(text).toContain(`1,000,000 × 2566 tinybar = ${hbar(e2.dailyGain, 2)} HBAR`);
    expect(text).toContain(
      `Extra per year: about ${hbar(e2.dailyGain * 365n, 0)} HBAR. Fee per year: about ${hbar(fee(e2.dailyGain * 365n), 0)} HBAR`,
    );
    const month = e2.dailyGain * 30n;
    const net = month - e2.forfeit;
    expect(text).toContain(
      `First 30-day month: ${hbar(month, 1)} HBAR extra, minus the lost switch day of about ${hbar(e2.forfeit, 0)} HBAR, ` +
        `is about ${hbar(net, 1)} HBAR. The fee is about ${hbar(fee(net), 1)} HBAR`,
    );
    expect(text).toContain(`For 1M HBAR on 0.0.23 that is about ${hbar(e2.forfeit, 0)} HBAR`);
  });
});
