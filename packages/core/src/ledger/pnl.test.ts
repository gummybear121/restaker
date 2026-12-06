import { describe, expect, it } from "vitest";
import { bytesToBase64 } from "../base64.ts";
import {
  capitalLedgerMessage,
  correctionLedgerMessage,
  costLedgerMessage,
  feeAssessedLedgerMessage,
  feeAssessmentId,
  feeCollectedLedgerMessage,
} from "./build.ts";
import { decodeLedgerMessage, encodeLedgerMessage, type LedgerMessage } from "./messages.ts";
import { pnlDailyLedgerMessage, pnlForPeriod } from "./pnl.ts";
import { replayLedger } from "./replay.ts";

/* CONSTRUCTED, NOT RECORDED: amounts and transaction IDs are placeholders built with the v1 builders. */
const AT = new Date("2026-12-06T00:05:00.000Z");
const SHA = "13fbcd6967037a2788443b470091a555396b7950ec769b40fe98e0711a7f6b06";
const HOLDER = "0.0.10223690";
const ASM = feeAssessmentId(HOLDER, 20792);

const messages: LedgerMessage[] = [
  capitalLedgerMessage(50_000_000_000n, "0.0.777", "0.0.777-1796428800-000000001", "seed", 20791, AT),
  costLedgerMessage("hcs", 1_000_000n, "tinybar", 20791, AT),
  feeAssessedLedgerMessage(
    HOLDER,
    {
      periodFrom: 20760,
      periodTo: 20790,
      extra: 160_158_306_000n,
      forfeitNet: 0n,
      basis: 160_158_306_000n,
      fee: 24_023_745_900n,
      excluded: [],
    },
    [SHA],
    20792,
    AT,
  ),
  feeCollectedLedgerMessage(HOLDER, 24_023_745_900n, "0.0.42-1796428900-000000002", ASM, 20792, AT),
  costLedgerMessage("hcs", 2_500_000n, "tinybar", 20792, AT),
  costLedgerMessage("hedera_fee", 120_000n, "tinybar", 20792, AT, { tx: "0.0.42-1796428900-000000002" }),
  costLedgerMessage("x402_inference", 3_000n, "usd_micros", 20792, AT, { inv: "b".repeat(64) }),
  capitalLedgerMessage(10_000_000_000n, "0.0.777", "0.0.777-1796428950-000000003", "top-up", 20792, AT),
  // A later period never counts toward 20792.
  feeCollectedLedgerMessage(HOLDER, 5n, "0.0.42-1796515300-000000004", ASM, 20793, AT),
];

describe("pnlForPeriod", () => {
  it("counts only pulled fees as revenue, keeps capital out, and sums tinybar costs", () => {
    const p = pnlForPeriod(messages, 20792);
    expect(p.feesCollected).toBe(24_023_745_900n);
    expect(p.refunds).toBe(0n);
    expect(p.rev).toBe(24_023_745_900n);
    expect(p.cost).toBe(2_620_000n);
    expect(p.costs.usdMicros).toBe(3_000n);
    expect(p.costs.byKind).toEqual({
      hcs: { tinybar: 2_500_000n, usdMicros: 0n },
      hedera_fee: { tinybar: 120_000n, usdMicros: 0n },
      x402_inference: { tinybar: 0n, usdMicros: 3_000n },
    });
    expect(p.capital).toBe(10_000_000_000n);
    expect(p.net).toBe(24_023_745_900n - 2_620_000n);
    expect(p.cumRev).toBe(24_023_745_900n);
    expect(p.cumCost).toBe(3_620_000n);
  });

  it("counts a repeated message id once and does not depend on order", () => {
    const shuffled = [...messages].reverse();
    expect(pnlForPeriod([...shuffled, ...messages], 20792)).toEqual(pnlForPeriod(messages, 20792));
  });

  it("subtracts a refund (correction.amt) from revenue in the correction's period", () => {
    const refund = correctionLedgerMessage(
      `fee_collected:0.0.42-1796428900-000000002`,
      "assessment used the wrong snapshot",
      "0.0.42-1796515400-000000005",
      20793,
      AT,
      4_000_000_000n,
    );
    const p = pnlForPeriod([...messages, refund], 20793);
    expect(p.feesCollected).toBe(5n);
    expect(p.refunds).toBe(4_000_000_000n);
    expect(p.rev).toBe(5n - 4_000_000_000n);
    expect(p.cumRev).toBe(24_023_745_900n + 5n - 4_000_000_000n);
    // A correction without amt moves nothing the P&L counts.
    const noMoney = correctionLedgerMessage(
      "snapshot:20792",
      "typo",
      "0.0.42-1796515500-000000006",
      20793,
      AT,
    );
    expect(pnlForPeriod([...messages, noMoney], 20793).rev).toBe(5n);
  });

  it("builds a pnl_daily message that round-trips and that the public replay confirms", () => {
    const msg = pnlDailyLedgerMessage(pnlForPeriod(messages, 20792), new Date("2026-12-06T00:00:00.000Z"));
    expect(msg).toMatchObject({
      id: "pnl_daily:20792",
      pd: 20792,
      rev: "24023745900",
      cost: "2620000",
      net: "24021125900",
      cumRev: "24023745900",
      cumCost: "3620000",
    });
    expect(decodeLedgerMessage(encodeLedgerMessage(msg))).toEqual(msg);

    const records = [...messages, msg].map((m, i) => ({
      consensus_timestamp: `${1796515200 + i}.000000001`,
      sequence_number: i + 1,
      message: bytesToBase64(new TextEncoder().encode(encodeLedgerMessage(m))),
      running_hash: "cmg=",
      payer_account_id: "0.0.1234",
    }));
    const replay = replayLedger(records);
    expect(replay.rejected).toEqual([]);
    expect(replay.pnlChecks).toHaveLength(1);
    expect(replay.pnlChecks[0]?.differs).toEqual([]);
  });

  it("agrees with the public replay period by period when there are refunds", () => {
    const refunds = [
      // Refund part of the 20792 collection in 20793, and more in 20794 with nothing else that day.
      correctionLedgerMessage(
        "fee_collected:0.0.42-1796428900-000000002",
        "assessment used the wrong snapshot",
        "0.0.42-1796515400-000000005",
        20793,
        AT,
        4_000_000_000n,
      ),
      correctionLedgerMessage(
        "fee_collected:0.0.42-1796428900-000000002",
        "second part of the refund",
        "0.0.42-1796601800-000000007",
        20794,
        AT,
        1_000n,
      ),
      // No amt: moves nothing.
      correctionLedgerMessage("snapshot:20792", "typo", "0.0.42-1796515500-000000006", 20793, AT),
    ];
    const book = [...messages, ...refunds];
    const pnls = [20791, 20792, 20793, 20794].map((pd) => pnlForPeriod(book, pd));
    const dailies = pnls.map((p) =>
      pnlDailyLedgerMessage(p, new Date(Date.UTC(1970, 0, 1) + (p.pd + 1) * 86_400_000)),
    );
    const records = [...book, ...dailies].map((m, i) => ({
      consensus_timestamp: `${1796515200 + i}.000000001`,
      sequence_number: i + 1,
      message: bytesToBase64(new TextEncoder().encode(encodeLedgerMessage(m))),
      running_hash: "cmg=",
      payer_account_id: "0.0.1234",
    }));
    const replay = replayLedger(records);
    expect(replay.rejected).toEqual([]);
    expect(replay.pnlChecks.map((c) => [c.period, c.differs])).toEqual(
      pnls.map((p) => [p.pd, [] as string[]]),
    );
    for (const p of pnls) {
      const row = replay.periods.find((r) => r.period === p.pd);
      expect(row).toBeDefined();
      expect([row?.feesCollected, row?.refunds, row?.costs.tinybar, row?.net]).toEqual([
        p.rev,
        p.refunds,
        p.cost,
        p.net,
      ]);
      expect([row?.cumulative.feesCollected, row?.cumulative.costsTinybar]).toEqual([p.cumRev, p.cumCost]);
    }
    expect(pnls[2]?.rev).toBe(5n - 4_000_000_000n);
    expect(pnls[3]).toMatchObject({
      rev: -1_000n,
      refunds: 1_000n,
      cumRev: 24_023_745_905n - 4_000_001_000n,
    });
  });
});
