import { describe, expect, it } from "vitest";
import { bytesToBase64 } from "../base64.ts";
import { encodeLedgerMessage, type LedgerMessage } from "./messages.ts";
import { decodeTopicMessage, replayLedger } from "./replay.ts";

/*
 * CONSTRUCTED, NOT RECORDED. No Restaker ledger topic exists yet (it waits for the KMS agent
 * account), so these mirror records are built here with the v1 schema in messages.ts. Where a field
 * needs a real value it comes from the real archive: the snapshot digests of periods 20792 and 20793
 * and the period-20792 R and T. Consensus timestamps fall on those UTC days (20792 × 86,400 =
 * 1796428800 = 2026-12-05T00:00:00Z). Running hashes, payer and transaction IDs are placeholders.
 */
const SHA_20792 = "13fbcd6967037a2788443b470091a555396b7950ec769b40fe98e0711a7f6b06";
const SHA_20793 = "1419e9f84e08ae7a72a4361a343e703b368eed39dfc09c172fe7d989703692cf";
const DAY_20792 = 1796428800;
const PAYER = "0.0.1234";
const INVOICE = "a".repeat(64);

const head = (id: string, pd: number) =>
  ({ p: "restaker", v: 1, id, pd, ts: new Date((pd * 86400 + 60) * 1000).toISOString() }) as const;

function b64(text: string): string {
  return bytesToBase64(new TextEncoder().encode(text));
}

function record(seq: number, msg: LedgerMessage | string, secondsAfter20792 = seq * 60) {
  return {
    consensus_timestamp: `${DAY_20792 + secondsAfter20792}.000000001`,
    sequence_number: seq,
    message: b64(typeof msg === "string" ? msg : encodeLedgerMessage(msg)),
    running_hash: b64(`constructed running hash ${seq}`),
    running_hash_version: 3,
    payer_account_id: PAYER,
    topic_id: "0.0.9999",
    chunk_info: null,
  };
}

const D = 86400; // seconds from 20792 to 20793

const book: LedgerMessage[] = [
  {
    ...head("snapshot:20792", 20792),
    t: "snapshot",
    R: "4967",
    T: "896254042100000000",
    b: "1",
    nodes: 31,
    sha: SHA_20792,
    src: "public-mainnet",
  },
  {
    ...head("capital:0.0.1234-1796428800-1", 20792),
    t: "capital",
    amt: "50000000000",
    from: "0.0.1234",
    tx: "0.0.1234-1796428800-1",
    note: "builder funding",
  },
  { ...head("cost:hcs:20792", 20792), t: "cost", kind: "hcs", amt: "1600000", cur: "tinybar" },
  {
    ...head("cost:infra_offchain:aaaaaaaa", 20792),
    t: "cost",
    kind: "infra_offchain",
    amt: "25000000",
    cur: "usd_micros",
    inv: INVOICE,
  },
  {
    ...head("snapshot:20793", 20793),
    t: "snapshot",
    R: "4967",
    T: "896254042100000000",
    b: "1",
    nodes: 31,
    sha: SHA_20793,
    src: "public-mainnet",
  },
  {
    ...head("cost:x402_inference:0.0.1234-1796515200-5", 20793),
    t: "cost",
    kind: "x402_inference",
    amt: "350000",
    cur: "tinybar",
    tx: "0.0.1234-1796515200-5",
  },
  { ...head("cost:hcs:20793", 20793), t: "cost", kind: "hcs", amt: "800000", cur: "tinybar" },
  {
    ...head("fee:0.0.10223690:2026-12", 20793),
    t: "fee_assessed",
    c: "0.0.10223690",
    pdFrom: 20763,
    pdTo: 20792,
    extra: "160158306000",
    forfeitNet: "0",
    rate: "0.15",
    fee: "24023745900",
    basis: [SHA_20792],
  },
  {
    ...head("collect:0.0.10223690:2026-12", 20793),
    t: "fee_collected",
    c: "0.0.10223690",
    fee: "20000000000",
    tx: "0.0.1234-1796515300-7",
    asm: "fee:0.0.10223690:2026-12",
  },
  // rev = 20,000,000,000; cost = 800,000 + 350,000; cumCost adds 20792's 1,600,000 (capital excluded).
  {
    ...head("pnl:20793", 20793),
    t: "pnl_daily",
    rev: "20000000000",
    cost: "1150000",
    net: "19998850000",
    cumRev: "20000000000",
    cumCost: "2750000",
  },
];

const bookRecords = () =>
  book.map((m, i) => record(i + 1, m, m.pd === 20793 ? D + (i + 1) * 60 : (i + 1) * 60));

describe("decodeTopicMessage", () => {
  it("decodes a base64 v1 message and counts its bytes", () => {
    const line = encodeLedgerMessage(book[0] as LedgerMessage);
    const d = decodeTopicMessage(b64(line));
    expect(d).toEqual({ ok: true, message: book[0], bytes: new TextEncoder().encode(line).length });
  });

  it("gives a reason for bytes that are not base64, UTF-8, JSON or schema v1", () => {
    expect(decodeTopicMessage("%%%")).toMatchObject({ ok: false, reason: "the message is not valid base64" });
    expect(decodeTopicMessage(bytesToBase64(new Uint8Array([0xff, 0xfe])))).toMatchObject({
      ok: false,
      reason: "the message is not valid UTF-8",
    });
    expect(decodeTopicMessage(b64("hello"))).toMatchObject({ ok: false, text: "hello" });
    const bad = decodeTopicMessage(
      b64(
        JSON.stringify({
          ...head("pnl:1", 20792),
          t: "pnl_daily",
          rev: "1.5",
          cost: "0",
          net: "0",
          cumRev: "0",
          cumCost: "0",
        }),
      ),
    );
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.reason).toMatch(/^not a ledger v1 message: rev: /);
    expect(decodeTopicMessage(b64(`{"p":"restaker","pad":"${"x".repeat(1100)}"}`))).toMatchObject({
      ok: false,
      reason: expect.stringMatching(/bytes; schema v1 messages are under 1024$/),
    });
  });
});

describe("replayLedger", () => {
  it("recomputes the P&L per period and in total from a constructed two-day book", () => {
    const r = replayLedger(bookRecords());
    expect(r.rejected).toEqual([]);
    expect(r.gaps).toEqual([]);
    expect(r.warnings).toEqual([]);
    expect(r.lastSequence).toBe(10);
    expect(r.entries.map((e) => e.message.t)).toEqual(book.map((m) => m.t));
    expect(r.entries[0]).toMatchObject({
      sequence: 1,
      payer: PAYER,
      duplicateOf: null,
      consensusTimestamp: "1796428860.000000001",
    });

    expect(r.total).toEqual({
      capitalIn: 50_000_000_000n,
      costs: {
        tinybar: 2_750_000n,
        usdMicros: 25_000_000n,
        byKind: {
          hcs: { tinybar: 2_400_000n, usdMicros: 0n },
          infra_offchain: { tinybar: 0n, usdMicros: 25_000_000n },
          x402_inference: { tinybar: 350_000n, usdMicros: 0n },
        },
      },
      feesAssessed: 24_023_745_900n,
      feesCollected: 20_000_000_000n,
      refunds: 0n,
      net: 19_997_250_000n,
      outstanding: 4_023_745_900n,
    });

    expect(
      r.periods.map((p) => [
        p.period,
        p.capitalIn,
        p.costs.tinybar,
        p.feesCollected,
        p.net,
        p.cumulative.net,
      ]),
    ).toEqual([
      [20792, 50_000_000_000n, 1_600_000n, 0n, -1_600_000n, -1_600_000n],
      [20793, 0n, 1_150_000n, 20_000_000_000n, 19_998_850_000n, 19_997_250_000n],
    ]);
    // Capital never enters net.
    expect(r.periods[0]?.net).toBe(-1_600_000n);

    expect(r.pnlChecks).toHaveLength(1);
    expect(r.pnlChecks[0]).toMatchObject({ sequence: 10, period: 20793, differs: [] });
  });

  it("gives the same result whatever order the records arrive in", () => {
    const records = bookRecords();
    expect(replayLedger([...records].reverse())).toEqual(replayLedger(records));
  });

  it("flags a pnl_daily whose figures do not match the replay", () => {
    const records = bookRecords();
    const wrong = { ...(book[9] as LedgerMessage), rev: "20000000001", cumCost: "1150000" } as LedgerMessage;
    records[9] = record(10, wrong, D + 600);
    const r = replayLedger(records);
    expect(r.pnlChecks[0]?.differs).toEqual(["rev", "cumCost"]);
    expect(r.pnlChecks[0]?.recomputed.cumCost).toBe(2_750_000n);
  });

  it("lists every rejected record with its reason and never drops one", () => {
    const records: unknown[] = [
      record(1, book[0] as LedgerMessage),
      record(2, "not json"),
      record(3, JSON.stringify({ ...head("x", 20792), p: "other", t: "capital" })),
      {
        ...record(4, book[1] as LedgerMessage),
        chunk_info: { number: 1, total: 2, initial_transaction_id: {} },
      },
      { sequence_number: 5, message: "e30=" }, // no consensus timestamp
      "garbage",
    ];
    const r = replayLedger(records);
    expect(r.entries).toHaveLength(1);
    expect(r.entries.length + r.rejected.length).toBe(records.length);
    expect(r.rejected.map((x) => [x.sequence, x.reason.slice(0, 40)])).toEqual([
      [2, "the message is not JSON (Unexpected toke"],
      [3, "not a ledger v1 message: p: Invalid inpu"],
      [4, "chunk 1 of 2; schema v1 messages are nev"],
      [5, "not a mirror topic-message record: conse"],
      [null, "not a mirror topic-message record: Inval"],
    ]);
    expect(r.rejected[0]?.text).toBe("not json");
    // Sequences 1 to 4 came through as records; 5 is not a valid record, so it counts as missing.
    expect(r.gaps).toEqual([]);
    expect(r.lastSequence).toBe(4);
  });

  it("reports sequence gaps, including a missing start, and repeated sequence numbers", () => {
    const r = replayLedger([
      record(3, book[0] as LedgerMessage),
      record(4, book[1] as LedgerMessage),
      record(4, book[1] as LedgerMessage),
      record(8, book[2] as LedgerMessage),
    ]);
    expect(r.gaps).toEqual([
      { from: 1, to: 2 },
      { from: 5, to: 7 },
    ]);
    expect(r.rejected).toMatchObject([
      { sequence: 4, reason: "sequence number 4 appears more than once in the mirror response" },
    ]);
    expect(r.lastSequence).toBe(8);
  });

  it("counts a repeated message id once and warns, saying whether the content differs", () => {
    const capital = book[1] as LedgerMessage;
    const r = replayLedger([
      record(1, capital),
      record(2, capital),
      record(3, { ...capital, note: "edited" } as LedgerMessage),
    ]);
    expect(r.total.capitalIn).toBe(50_000_000_000n);
    expect(r.entries.map((e) => e.duplicateOf)).toEqual([null, 1, 1]);
    expect(r.warnings.map((w) => [w.sequence, w.text])).toEqual([
      [2, `repeats message id "${capital.id}" first published at sequence 1; only the first is counted`],
      [
        3,
        `repeats message id "${capital.id}" first published at sequence 1 with different content; only the first is counted`,
      ],
    ]);
  });

  it("warns on collections without an assessment, over-collection, stray corrections and clock order", () => {
    const assessed = book[7] as LedgerMessage;
    const collected = book[8] as LedgerMessage;
    const r = replayLedger([
      record(1, assessed),
      record(2, { ...collected, fee: "24023745901" } as LedgerMessage),
      record(3, { ...collected, id: "collect:orphan", asm: "fee:nobody" } as LedgerMessage),
      record(
        4,
        {
          ...head("corr:1", 20793),
          t: "correction",
          ref: "collect:missing",
          reason: "wrong pull",
          refundTx: "0.0.1234-1796515400-9",
        },
        10,
      ),
    ]);
    expect(r.warnings.map((w) => w.sequence)).toEqual([1, 3, 4, 4]);
    expect(r.warnings[0]?.text).toContain("but 24023745901 was collected against it");
    expect(r.warnings[1]?.text).toContain(`cites assessment "fee:nobody", which is not on the topic`);
    expect(r.warnings[2]?.text).toContain("is not after that of sequence 3");
    expect(r.warnings[3]?.text).toContain(`refers to "collect:missing", which is not on the topic`);
    // Revenue counts what was pulled, with or without an assessment on the topic.
    expect(r.total.feesCollected).toBe(44_023_745_901n);
  });

  describe("refunds (correction.amt)", () => {
    // A third day, 20794: 3,000,000,000 tinybar of the 20793 collection is refunded.
    const refund: LedgerMessage = {
      ...head("correction:0.0.1234-1796601700-11", 20794),
      t: "correction",
      ref: "collect:0.0.10223690:2026-12",
      reason: "assessment used the wrong snapshot",
      refundTx: "0.0.1234-1796601700-11",
      amt: "3000000000",
    };
    const cost: LedgerMessage = {
      ...head("cost:hcs:20794", 20794),
      t: "cost",
      kind: "hcs",
      amt: "400000",
      cur: "tinybar",
    };
    // rev = 0 − 3,000,000,000; cost = 400,000; cumRev = 20,000,000,000 − 3,000,000,000.
    const pnl: LedgerMessage = {
      ...head("pnl:20794", 20794),
      t: "pnl_daily",
      rev: "-3000000000",
      cost: "400000",
      net: "-3000400000",
      cumRev: "17000000000",
      cumCost: "3150000",
    };
    const records = () => [
      ...bookRecords(),
      record(11, refund, 2 * D + 60),
      record(12, cost, 2 * D + 120),
      record(13, pnl, 2 * D + 180),
    ];

    it("subtracts a refund from revenue in the correction's own period; net and cumulative follow", () => {
      const r = replayLedger(records());
      expect(r.rejected).toEqual([]);
      expect(r.warnings).toEqual([]);
      const day = r.periods.find((p) => p.period === 20794);
      expect(day).toMatchObject({
        feesCollected: -3_000_000_000n,
        refunds: 3_000_000_000n,
        net: -3_000_400_000n,
        cumulative: { feesCollected: 17_000_000_000n, costsTinybar: 3_150_000n, net: 16_996_850_000n },
      });
      // The period it refunds keeps its own revenue.
      expect(r.periods.find((p) => p.period === 20793)?.feesCollected).toBe(20_000_000_000n);
      expect(r.total).toMatchObject({
        feesCollected: 17_000_000_000n,
        refunds: 3_000_000_000n,
        net: 16_996_850_000n,
        // Outstanding compares the assessment with what was pulled, refunds or not.
        outstanding: 4_023_745_900n,
      });
      expect(r.pnlChecks.map((c) => [c.period, c.differs])).toEqual([
        [20793, []],
        [20794, []],
      ]);
    });

    it("flags a pnl_daily that ignores the refund", () => {
      const all = records();
      all[12] = record(13, { ...pnl, rev: "0", net: "-400000", cumRev: "20000000000" }, 2 * D + 180);
      expect(replayLedger(all).pnlChecks[1]?.differs).toEqual(["rev", "net", "cumRev"]);
    });

    it("counts a correction without amt as no money and warns on a negative refund", () => {
      const noMoney: LedgerMessage = {
        ...head("correction:0.0.1234-1796601700-12", 20794),
        t: "correction",
        ref: "snapshot:20793",
        reason: "typo",
        refundTx: "0.0.1234-1796601700-12",
      };
      const r = replayLedger([...bookRecords(), record(11, noMoney, 2 * D + 60)]);
      expect(r.total.refunds).toBe(0n);
      expect(r.total.feesCollected).toBe(20_000_000_000n);
      // A correction that moves no money opens no period row.
      expect(r.periods.map((p) => p.period)).toEqual([20792, 20793]);

      const negative = replayLedger([
        ...bookRecords(),
        record(11, { ...refund, amt: "-5" } as LedgerMessage, 2 * D + 60),
      ]);
      expect(negative.warnings.map((w) => [w.sequence, w.text])).toEqual([
        [11, `correction "${refund.id}" has a negative amount -5`],
      ]);
    });
  });

  it("returns an empty book for an empty topic", () => {
    const r = replayLedger([]);
    expect(r).toMatchObject({
      entries: [],
      rejected: [],
      gaps: [],
      lastSequence: null,
      periods: [],
      pnlChecks: [],
    });
    expect(r.total.net).toBe(0n);
  });
});
