import type { LedgerMessage } from "@restaker/core";
import {
  correctionLedgerMessage,
  costLedgerMessage,
  decodeLedgerMessage,
  feeCollectedLedgerMessage,
  periodStartSeconds,
  replayLedger,
} from "@restaker/core";
import type { EnqueueResult } from "@restaker/db";
import { describe, expect, it } from "vitest";
import { PeriodNotFinishedError, type HcsCostResult } from "./ledger-costs.ts";
import { runPnlDaily, type PnlDailyDeps } from "./pnl-daily.ts";

const PD = 20792;
const at = (pd: number, h = 12) => new Date((periodStartSeconds(pd) + h * 3600) * 1000);
const TX = (n: number) => `0.0.9203808-${1796400000 + n}-000000000`;

function deps(messages: LedgerMessage[], hcs: HcsCostResult | ((pd: number) => HcsCostResult)) {
  const outbox = new Map<string, string>();
  const calls: string[] = [];
  const d: PnlDailyDeps = {
    queueHcsCost: (period) => {
      calls.push(`hcs:${period}`);
      const r = typeof hcs === "function" ? hcs(period) : hcs;
      if (r.result !== "no-messages") {
        const m = costLedgerMessage(
          "hcs",
          r.amount,
          "tinybar",
          period,
          new Date(periodStartSeconds(period + 1) * 1000),
        );
        messages.push(m);
      }
      return Promise.resolve(r);
    },
    messages: () => {
      calls.push("messages");
      return Promise.resolve({ messages: [...messages], rejected: 0 });
    },
    enqueue: (id, payload) => {
      calls.push(`enqueue:${id}`);
      const had = outbox.get(id);
      let r: EnqueueResult = "queued";
      if (had !== undefined) r = had === payload ? "duplicate" : "conflict";
      else outbox.set(id, payload);
      return Promise.resolve(r);
    },
  };
  return { d, outbox, calls };
}

const book = (): LedgerMessage[] => [
  feeCollectedLedgerMessage(
    "0.0.10928850",
    1_000_000n,
    TX(1),
    "fee_assessed:0.0.10928850:2026-11",
    PD,
    at(PD),
  ),
  costLedgerMessage("hedera_fee", 300_000n, "tinybar", PD, at(PD, 13), { tx: TX(3) }),
  correctionLedgerMessage("fee_collected:" + TX(1), "over-assessed", TX(2), PD + 1, at(PD + 1), 100_000n),
  costLedgerMessage("hedera_fee", 50_000n, "tinybar", PD + 1, at(PD + 1, 14), { tx: TX(4) }),
];

describe("runPnlDaily", () => {
  it("queues the day's HCS cost first, then publishes pnl_daily at the period close", async () => {
    const { d, outbox, calls } = deps(book(), { period: PD, result: "queued", amount: 20_000n, messages: 4 });
    const r = await runPnlDaily(d, { now: at(PD + 1, 1) });
    expect(calls).toEqual(["hcs:20792", "messages", "enqueue:pnl_daily:20792"]);
    expect(r).toMatchObject({ period: PD, rev: 1_000_000n, cost: 320_000n, net: 680_000n, result: "queued" });
    const msg = decodeLedgerMessage(outbox.get("pnl_daily:20792") ?? "");
    expect(msg).toMatchObject({
      t: "pnl_daily",
      pd: PD,
      ts: "2026-12-06T00:00:00.000Z",
      rev: "1000000",
      cost: "320000",
    });
  });

  it("subtracts a refund in its own period and carries the cumulative totals", async () => {
    const { d } = deps(book(), { period: PD + 1, result: "no-messages" });
    const r = await runPnlDaily(d, { period: PD + 1, now: at(PD + 2, 1) });
    expect(r).toMatchObject({
      rev: -100_000n,
      cost: 50_000n,
      net: -150_000n,
      cumRev: 900_000n,
      cumCost: 350_000n,
    });
  });

  it("a re-run is a duplicate; a late fee after publication is a conflict, never a rewrite", async () => {
    const messages = book();
    const { d, outbox } = deps(messages, { period: PD, result: "no-messages" });
    await runPnlDaily(d, { period: PD, now: at(PD + 1, 1) });
    const first = outbox.get("pnl_daily:20792");
    expect((await runPnlDaily(d, { period: PD, now: at(PD + 1, 2) })).result).toBe("duplicate");
    messages.push(costLedgerMessage("hedera_fee", 7n, "tinybar", PD, at(PD, 23), { tx: TX(5) }));
    expect((await runPnlDaily(d, { period: PD, now: at(PD + 1, 3) })).result).toBe("conflict");
    expect(outbox.get("pnl_daily:20792")).toBe(first);
  });

  it("refuses a period that has not ended", async () => {
    const { d, calls } = deps(book(), { period: PD, result: "no-messages" });
    await expect(runPnlDaily(d, { period: PD, now: at(PD, 23) })).rejects.toBeInstanceOf(
      PeriodNotFinishedError,
    );
    expect(calls).toEqual([]);
  });

  it("defaults to yesterday, and the public replay agrees with what it published", async () => {
    const messages = book();
    const { d, outbox } = deps(messages, (pd) => ({ period: pd, result: "no-messages" }));
    await runPnlDaily(d, { now: at(PD + 1, 1) });
    await runPnlDaily(d, { now: at(PD + 2, 1) });
    const lines = [...messages.map((m) => JSON.stringify(m)), ...outbox.values()];
    const records = lines.map((line, i) => ({
      consensus_timestamp: `${1796400000 + i}.000000000`,
      sequence_number: i + 1,
      running_hash: Buffer.alloc(48, i).toString("base64"),
      message: Buffer.from(line).toString("base64"),
    }));
    const replay = replayLedger(records);
    expect(replay.rejected).toEqual([]);
    expect(replay.pnlChecks.every((c) => c.differs.length === 0)).toBe(true);
    expect(replay.pnlChecks.map((c) => c.period)).toEqual([PD, PD + 1]);
  });
});
