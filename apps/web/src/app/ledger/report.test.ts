import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { describe, expect, it } from "vitest";
import {
  allowanceLedgerMessage,
  assessFee,
  bytesToBase64,
  correctionLedgerMessage,
  DEFAULT_FEE_TERMS,
  encodeLedgerMessage,
  feeAssessedLedgerMessage,
  feeCollectedLedgerMessage,
  ledgerHolder,
  type LedgerMessage,
  merkleRoot,
  moveExecutedLedgerMessage,
  payoutTriggerLedgerMessage,
  pnlDailyLedgerMessage,
  pnlForPeriod,
  replayLedger,
} from "@restaker/core";
import { checkFeeBases } from "../../lib/ledger.ts";
import { LedgerReport } from "./report.tsx";

/*
 * CONSTRUCTED, NOT RECORDED: the topic below is built with core's ledger builders. The digests of
 * 20792 and 20793 are the real archive digests; 20794's, holders, amounts and transaction IDs are
 * placeholders. Rendered on the server; the page renders the same component in the browser.
 */
const SHA: Record<number, string> = {
  20792: "13fbcd6967037a2788443b470091a555396b7950ec769b40fe98e0711a7f6b06",
  20793: "1419e9f84e08ae7a72a4361a343e703b368eed39dfc09c172fe7d989703692cf",
  20794: "a".repeat(64),
};
const ACCOUNT = "0.0.10223690";
const at = (pd: number) => new Date((pd + 1) * 86_400_000);
const TX = (n: number) => `0.0.5005-${1796428800 + n}-000000001`;

const head = (id: string, pd: number) => ({ p: "restaker", v: 1, id, pd, ts: at(pd).toISOString() }) as const;
const snapshot = (pd: number): LedgerMessage => ({
  ...head(`snapshot:${pd}`, pd),
  t: "snapshot",
  R: "4967",
  T: "896254042100000000",
  b: "1",
  nodes: 31,
  sha: SHA[pd] ?? "",
  src: "public-mainnet",
});

function rec(seq: number, m: LedgerMessage) {
  return {
    consensus_timestamp: `${1796428800 + seq}.000000001`,
    sequence_number: seq,
    message: bytesToBase64(new TextEncoder().encode(encodeLedgerMessage(m))),
    running_hash: "AAAA",
    payer_account_id: "0.0.5005",
  };
}

function text(html: string): string {
  return html
    .replace(/<[^>]*>/g, " ")
    .replace(/&#x27;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ")
    .trim();
}

async function topic() {
  const hashed = await ledgerHolder(ACCOUNT, "constructed-ledger-salt", true);
  const assessment = assessFee(
    [20792, 20793].map((period) => ({ period, stakeHbar: 1_000_000n, rateNew: 4_967n, rateOld: 2_401n })),
    { ...DEFAULT_FEE_TERMS, firstPeriod: 20792 },
  );
  const good = feeAssessedLedgerMessage(
    hashed,
    assessment,
    [await merkleRoot([SHA[20792], SHA[20793], SHA[20794]].map((s) => s ?? ""))],
    20793,
    at(20794),
  );
  const wrong = { ...good, id: "fee_assessed:wrong", c: "0.0.1001", basis: ["b".repeat(64)] };
  const collected = feeCollectedLedgerMessage(hashed, 10_000_000n, TX(1), good.id, 20794, at(20794));
  const refund = correctionLedgerMessage(collected.id, "wrong pull", TX(2), 20794, at(20794), 4_000_000n);
  const body: LedgerMessage[] = [
    snapshot(20792),
    snapshot(20793),
    snapshot(20794),
    moveExecutedLedgerMessage(
      { holder: hashed, from: 8, to: 21, tx: `${ACCOUNT}-1796428900-000000001`, dec: "decision:20791:x" },
      20791,
      at(20791),
    ),
    allowanceLedgerMessage(hashed, 5_000_000_000n, "granted", TX(3), 20791, at(20791)),
    payoutTriggerLedgerMessage(hashed, TX(4), "pre_assessment", 20793, at(20793)),
    good,
    wrong,
    collected,
    refund,
  ];
  const right = pnlDailyLedgerMessage(pnlForPeriod(body, 20794), at(20795));
  // A pnl_daily for the same day that ignores the refund, published under another id.
  const stale = {
    ...right,
    id: "pnl_daily:20794:stale",
    rev: "10000000",
    net: "10000000",
    cumRev: "10000000",
  };
  const replay = replayLedger([...body, right, stale].map((m, i) => rec(i + 1, m)));
  return { hashed, replay, checks: await checkFeeBases(replay.entries) };
}

describe("LedgerReport", () => {
  it("shows refunds, the P&L check, fee basis results and the new message types without resolving holders", async () => {
    const { hashed, replay, checks } = await topic();
    expect(replay.rejected).toEqual([]);
    expect(checks.map((c) => c.status)).toEqual(["match", "mismatch"]);
    const html = renderToString(createElement(LedgerReport, { replay, basis: { state: "done", checks } }));
    const t = text(html);

    // Books: 0.1 HBAR collected, 0.04 refunded, 0.06 revenue.
    expect(t).toContain("Fees collected 0.1 HBAR");
    expect(t).toContain("Refunds 0.04 HBAR");
    expect(t).toContain("Revenue (fees collected minus refunds) 0.06 HBAR");
    // The stale pnl_daily is flagged on the fields it got wrong; the right one matches.
    expect(t).toContain("0.1 ≠ 0.06");
    expect(t).toContain("Differs: rev, net, cumRev");
    expect(t).toContain("Matches");
    // Fee basis.
    expect(t).toContain("Matches: rebuilt from the 3 snapshot digest(s) of periods 20792–20794");
    expect(t).toContain("Mismatch: no window of the topic's snapshots gives the published root");
    expect(t).toContain("1 daily P&L difference(s)");
    expect(t).toContain("1 fee basis problem(s)");
    // New message types and privacy.
    expect(t).toContain("Payout triggers");
    expect(t).toContain("before a fee assessment");
    expect(t).toContain("Allowances");
    expect(t).toContain("granted 50");
    expect(t).toContain("not published (hashed holder)");
    expect(t).toContain(`${hashed} (hashed)`);
    expect(hashed).toMatch(/^h:[0-9a-f]{32}$/);
    expect(t).not.toContain(ACCOUNT);
  });

  it("says the basis check is running before it finishes", async () => {
    const { replay } = await topic();
    const t = text(renderToString(createElement(LedgerReport, { replay, basis: { state: "checking" } })));
    expect(t).toContain("Checking…");
  });
});
