import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  allowanceLedgerMessage,
  assessFee,
  buildSnapshot,
  bytesToBase64,
  correctionLedgerMessage,
  DEFAULT_FEE_TERMS,
  decisionLedgerMessage,
  decisionSetLedgerMessage,
  encodeLedgerMessage,
  feeAssessedLedgerMessage,
  feeCollectedLedgerMessage,
  ledgerHolder,
  type LedgerMessage,
  merkleRoot,
  moveExecutedLedgerMessage,
  payoutTriggerLedgerMessage,
  type Proposal,
  replayLedger,
  snapshotLedgerMessage,
} from "@restaker/core";
import {
  checkFeeBases,
  chooseTopic,
  consensusTime,
  describeLedgerMessage,
  feeBasisWindows,
  fetchTopicMessages,
  firstPageUrl,
  hashscanTransactionUrl,
  hbarExact,
  ledgerSections,
  nextPageUrl,
  txText,
  usdMicros,
} from "./ledger.ts";

/*
 * CONSTRUCTED, NOT RECORDED. No Restaker ledger topic exists yet, so the mirror pages below are built
 * from schema v1 messages. The snapshot digest is the real period-20792 archive digest; the topic ID,
 * payer, running hashes and timestamps are placeholders. No network calls: fetch is injected.
 */
const SHA_20792 = "13fbcd6967037a2788443b470091a555396b7950ec769b40fe98e0711a7f6b06";
const TOPIC = "0.0.9999";

const snapshot: LedgerMessage = {
  p: "restaker",
  v: 1,
  t: "snapshot",
  id: "snapshot:20792",
  pd: 20792,
  ts: "2026-12-05T00:00:21.000Z",
  R: "4967",
  T: "896254042100000000",
  b: "1",
  nodes: 31,
  sha: SHA_20792,
  src: "public-mainnet",
};
const cost: LedgerMessage = {
  p: "restaker",
  v: 1,
  t: "cost",
  id: "cost:hcs:20792",
  pd: 20792,
  ts: "2026-12-05T23:59:00.000Z",
  kind: "hcs",
  amt: "1600000",
  cur: "tinybar",
};

function rec(seq: number, m: LedgerMessage) {
  return {
    consensus_timestamp: `${1796428800 + seq}.000000001`,
    sequence_number: seq,
    message: bytesToBase64(new TextEncoder().encode(encodeLedgerMessage(m))),
    running_hash: "AAAA",
    payer_account_id: "0.0.1234",
    topic_id: TOPIC,
  };
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

describe("chooseTopic", () => {
  it("prefers a valid query parameter, then the environment, and reports bad values", () => {
    expect(chooseTopic("0.0.42", "0.0.7")).toEqual({ kind: "topic", topicId: "0.0.42", source: "query" });
    expect(chooseTopic(undefined, " 0.0.7 ")).toEqual({ kind: "topic", topicId: "0.0.7", source: "env" });
    expect(chooseTopic("", "")).toEqual({ kind: "none" });
    expect(chooseTopic("0.0.x", "0.0.7")).toEqual({ kind: "invalid", value: "0.0.x" });
    expect(chooseTopic(undefined, "nope")).toEqual({ kind: "invalid", value: "nope" });
  });
});

describe("mirror paging", () => {
  it("resolves links.next on the mirror and refuses other hosts", () => {
    expect(nextPageUrl("/api/v1/topics/0.0.9999/messages?limit=100&sequencenumber=gt:100")).toBe(
      "https://mainnet-public.mirrornode.hedera.com/api/v1/topics/0.0.9999/messages?limit=100&sequencenumber=gt:100",
    );
    expect(nextPageUrl(null)).toBeNull();
    expect(() => nextPageUrl("https://evil.example/api")).toThrow(/another host/);
  });

  it("follows links.next to the end and feeds the replay", async () => {
    const urls: string[] = [];
    const pages = new Map<string, unknown>([
      [
        firstPageUrl(TOPIC),
        {
          messages: [rec(1, snapshot)],
          links: { next: "/api/v1/topics/0.0.9999/messages?limit=100&sequencenumber=gt:1" },
        },
      ],
      [
        nextPageUrl("/api/v1/topics/0.0.9999/messages?limit=100&sequencenumber=gt:1") ?? "",
        { messages: [rec(2, cost)], links: { next: null } },
      ],
    ]);
    const out = await fetchTopicMessages(TOPIC, {
      fetch: async (url) => {
        urls.push(url);
        return json(pages.get(url) ?? { messages: [], links: { next: null } });
      },
    });
    expect(urls).toHaveLength(2);
    expect(out).toMatchObject({ pages: 2, truncated: false });
    const replay = replayLedger(out.records);
    expect(replay.rejected).toEqual([]);
    expect(replay.total.costs.tinybar).toBe(1_600_000n);
    expect(replay.total.net).toBe(-1_600_000n);
  });

  it("stops at the page limit and says so, and explains HTTP errors", async () => {
    const endless = async () => json({ messages: [rec(1, snapshot)], links: { next: "/api/v1/next" } });
    await expect(fetchTopicMessages(TOPIC, { fetch: endless, maxPages: 3 })).resolves.toMatchObject({
      pages: 3,
      truncated: true,
    });
    await expect(fetchTopicMessages(TOPIC, { fetch: async () => json({}, 404) })).rejects.toThrow(
      "topic 0.0.9999 was not found on mainnet",
    );
    await expect(fetchTopicMessages(TOPIC, { fetch: async () => json({}, 503) })).rejects.toThrow("HTTP 503");
  });
});

describe("display", () => {
  it("shows tinybar exactly, small costs included", () => {
    expect(hbarExact(1_600_000n)).toBe("0.016");
    expect(hbarExact(123_456_700_000_000n)).toBe("1,234,567");
    expect(hbarExact(-50_000_000n)).toBe("-0.5");
    expect(hbarExact(1n)).toBe("0.00000001");
  });

  it("shows USD micros exactly", () => {
    expect(usdMicros(25_000_000n)).toBe("$25.00");
    expect(usdMicros(1_500n)).toBe("$0.0015");
    expect(usdMicros(1_234_567_890n)).toBe("$1,234.56789");
  });

  it("links a message to HashScan and dates it", () => {
    expect(hashscanTransactionUrl("1796428821.000000001")).toBe(
      "https://hashscan.io/mainnet/transaction/1796428821.000000001",
    );
    expect(consensusTime("1796428821.123456789")).toBe("2026-12-05T00:00:21.123Z");
  });

  it("summarises messages in one line", () => {
    expect(describeLedgerMessage(cost)).toBe("hcs: 0.016 HBAR");
    expect(describeLedgerMessage(snapshot)).toBe(
      "R 4967, T 8,962,540,421 HBAR, b 1, 31 nodes, sha 13fbcd696703…",
    );
  });
});

/*
 * Fee basis vectors, CONSTRUCTED with core's own builders. The snapshot is the real archived period
 * 20792 (packages/core/test/fixtures), re-dated to each period; the digests of 20792 and 20793 are the
 * real archive digests, the others are SHA-256 of a label. Holders, amounts and transaction IDs are
 * placeholders. The expected roots come from core's merkleRoot, never from ledger.ts.
 */
const FIXTURES = join(import.meta.dirname, "../../../../packages/core/test/fixtures/mainnet/pd-20792");
const fixture = (f: string) => readFileSync(join(FIXTURES, f), "utf8");
const SNAPSHOT_20792 = buildSnapshot(fixture("network-stake.json"), [
  fixture("network-nodes-1.json"),
  fixture("network-nodes-2.json"),
]);
const SHA_20793 = "1419e9f84e08ae7a72a4361a343e703b368eed39dfc09c172fe7d989703692cf";
const digestOf = (p: number): string =>
  p === 20792
    ? SHA_20792
    : p === 20793
      ? SHA_20793
      : createHash("sha256").update(`constructed archive digest ${p}`).digest("hex");
const at = (pd: number) => new Date((pd + 1) * 86_400_000);
const snapshotMsg = (pd: number, sha = digestOf(pd)) =>
  snapshotLedgerMessage({ ...SNAPSHOT_20792, period: pd }, sha, "public-mainnet", at(pd));

const HOLDER = "0.0.10223690";
const SALT = "constructed-ledger-salt";
const TX = (n: number) => `0.0.5005-${1796428800 + n}-000000001`;

/** An assessment of pd 20792..20793 (two periods at 2,401 → 4,967 on 1,000,000 HBAR). */
function assessment(forfeit: bigint) {
  const periods = [20792, 20793].map((period) => ({
    period,
    stakeHbar: 1_000_000n,
    rateNew: 4_967n,
    rateOld: 2_401n,
  }));
  return assessFee(periods, { ...DEFAULT_FEE_TERMS, firstPeriod: 20792 }, forfeit);
}

function feeMsg(holder: string, basis: string[], forfeit = 0n) {
  return feeAssessedLedgerMessage(holder, assessment(forfeit), basis, 20793, at(20794));
}

function records(messages: LedgerMessage[]) {
  return messages.map((m, i) => rec(i + 1, m));
}

describe("fee basis windows", () => {
  it("tries pdFrom+1..pdTo+1 and pdFrom..pdTo+1 when nothing was netted, only the latter otherwise", () => {
    const zero = feeMsg(HOLDER, [SHA_20792]);
    expect([zero.pdFrom, zero.pdTo]).toEqual([20792, 20793]);
    expect(feeBasisWindows(zero)).toEqual([
      { kind: "later", from: 20793, to: 20794 },
      { kind: "first", from: 20792, to: 20794 },
    ]);
    expect(feeBasisWindows(feeMsg(HOLDER, [SHA_20792], 24_010_000n))).toEqual([
      { kind: "first", from: 20792, to: 20794 },
    ]);
  });

  it("uses exactly the published range when the message states basisFrom..basisTo", () => {
    const stated = { ...feeMsg(HOLDER, [SHA_20792]), basisFrom: 20792, basisTo: 20792 };
    expect(feeBasisWindows(stated)).toEqual([{ kind: "published", from: 20792, to: 20792 }]);
  });
});

describe("checkFeeBases", () => {
  const snaps = [20791, 20792, 20793, 20794].map((p) => snapshotMsg(p));
  const firstRoot = () => merkleRoot([20792, 20793, 20794].map(digestOf));
  const laterRoot = () => merkleRoot([20793, 20794].map(digestOf));

  it("matches a first assessment that nets the switch day, rebuilt from the topic's snapshots", async () => {
    const fee = feeMsg(HOLDER, [await firstRoot()], 24_010_000n);
    const [check] = await checkFeeBases(replayLedger(records([...snaps, fee])).entries);
    expect(check).toMatchObject({
      sequence: 5,
      id: "fee_assessed:0.0.10223690:2026-12",
      status: "match",
      published: await firstRoot(),
      matched: { kind: "first", from: 20792, to: 20794, missing: [] },
      missing: [],
    });
    expect(check?.detail).toBe("rebuilt from the 3 snapshot digest(s) of periods 20792–20794");
  });

  it("matches either window when nothing was netted, and names the one that matched", async () => {
    const later = feeMsg(HOLDER, [await laterRoot()]);
    const first = feeMsg(HOLDER, [await firstRoot()]);
    const checks = await checkFeeBases(
      replayLedger(records([...snaps, later, { ...first, id: "fee_assessed:other" }])).entries,
    );
    expect(checks.map((c) => [c.status, c.matched?.kind])).toEqual([
      ["match", "later"],
      ["match", "first"],
    ]);
  });

  it("treats a single digest as its own root", async () => {
    const one = feeAssessedLedgerMessage(
      HOLDER,
      assessFee([{ period: 20792, stakeHbar: 1n, rateNew: 4_967n, rateOld: 0n }], {
        ...DEFAULT_FEE_TERMS,
        firstPeriod: 20792,
      }),
      [SHA_20793],
      20792,
      at(20793),
    );
    expect(await merkleRoot([SHA_20793])).toBe(SHA_20793);
    const [check] = await checkFeeBases(replayLedger(records([...snaps, one])).entries);
    expect(check).toMatchObject({ status: "match", matched: { kind: "later", from: 20793, to: 20793 } });
  });

  it("reports a mismatch when no window gives the published root", async () => {
    // The right digests in the wrong order, and a later-window root on a message that netted a forfeit.
    const reversed = feeMsg(HOLDER, [await merkleRoot([20794, 20793, 20792].map(digestOf))]);
    const netted = { ...feeMsg(HOLDER, [await laterRoot()], 24_010_000n), id: "fee_assessed:netted" };
    const checks = await checkFeeBases(replayLedger(records([...snaps, reversed, netted])).entries);
    expect(checks.map((c) => c.status)).toEqual(["mismatch", "mismatch"]);
    expect(checks[0]?.windows.map((w) => w.root)).toEqual([await laterRoot(), await firstRoot()]);
    expect(checks[1]?.windows).toHaveLength(1);
    expect(checks[1]?.detail).toContain("periods 20792–20794 give");
  });

  it("uses the first snapshot of a period and ignores a later conflicting one", async () => {
    const fee = feeMsg(HOLDER, [await firstRoot()], 24_010_000n);
    const forged = { ...snapshotMsg(20793, "f".repeat(64)), id: "snapshot:20793:again" };
    const [check] = await checkFeeBases(replayLedger(records([...snaps, forged, fee])).entries);
    expect(check?.status).toBe("match");
  });

  it("reports the missing periods when a snapshot is not on the topic", async () => {
    const without = snaps.filter((s) => s.pd !== 20794);
    const fee = feeMsg(HOLDER, [await firstRoot()]);
    const [check] = await checkFeeBases(replayLedger(records([...without, fee])).entries);
    expect(check).toMatchObject({ status: "missing", missing: [20794], matched: null });
    expect(check?.detail).toBe(
      "the topic has no snapshot for period(s) 20794, so the root cannot be rebuilt",
    );

    // pdFrom's snapshot only decides the first window: the later one is complete but does not match.
    const noFirst = snaps.filter((s) => s.pd !== 20792);
    const [c2] = await checkFeeBases(replayLedger(records([...noFirst, fee])).entries);
    expect(c2).toMatchObject({ status: "missing", missing: [20792] });
  });

  it("refuses a basis that is not exactly one root", async () => {
    const two = feeMsg(HOLDER, [SHA_20792, SHA_20793]);
    const [check] = await checkFeeBases(replayLedger(records([...snaps, two])).entries);
    expect(check).toMatchObject({ status: "malformed", published: null, windows: [] });
    expect(check?.detail).toBe("the basis carries 2 hashes; it should carry one Merkle root");
  });

  it("checks a hashed holder's fee without resolving the holder", async () => {
    const hashed = await ledgerHolder(HOLDER, SALT, true);
    expect(hashed).toMatch(/^h:[0-9a-f]{32}$/);
    const [check] = await checkFeeBases(
      replayLedger(records([...snaps, feeMsg(hashed, [await firstRoot()])])).entries,
    );
    expect(check).toMatchObject({ holder: hashed, status: "match" });
  });
});

describe("hashed holders", () => {
  it("shows a left-out transaction ID as not published", async () => {
    const hashed = await ledgerHolder(HOLDER, SALT, true);
    const move = moveExecutedLedgerMessage(
      { holder: hashed, from: 8, to: 21, tx: `${HOLDER}-1796428900-000000001`, dec: "decision:20792:x" },
      20792,
      at(20792),
    );
    expect(move.tx).toBeUndefined();
    expect(describeLedgerMessage(move)).toBe(`${hashed}: node 8 → 21, tx not published (hashed holder)`);
    expect(describeLedgerMessage(move)).not.toContain(HOLDER);
    expect(txText(hashed, undefined)).toBe("not published (hashed holder)");
    expect(txText(HOLDER, undefined)).toBe("not published");
    expect(txText(HOLDER, TX(1))).toBe(TX(1));
  });
});

describe("ledgerSections", () => {
  function proposal(accountId: string): Proposal {
    return {
      clientId: `client-${accountId}`,
      accountId,
      fromNode: 8,
      fromRemoved: false,
      toNode: 21,
      stake: 100_000_000_000_000n,
      rateOld: 2_401n,
      rateNew: 4_967n,
      projectedDailyGain: 2_566_000_000n,
      forfeit: 2_401_000_000n,
      breakevenDays: 1n,
      algoVersion: "wf-v1.0.0",
      snapshotHash: SHA_20792,
      period: 20792,
    };
  }

  it("groups every message type and attributes refunds to the assessment", async () => {
    const decisions = ["0.0.1001", "0.0.1002", "0.0.1003"].map((a) =>
      decisionLedgerMessage(proposal(a), at(20791)),
    );
    const set = await decisionSetLedgerMessage(decisions, 20792, at(20791));
    const fee = feeMsg(HOLDER, [await merkleRoot([SHA_20792])]);
    const collected = feeCollectedLedgerMessage(HOLDER, 5_000n, TX(2), fee.id, 20794, at(20794));
    const refund = correctionLedgerMessage(collected.id, "wrong basis", TX(3), 20795, at(20795), 1_500n);
    const noMoney = correctionLedgerMessage(fee.id, "typo", TX(4), 20795, at(20795));
    const messages: LedgerMessage[] = [
      // One decision published on its own, re-dated to 20791 for a second day.
      { ...decisionLedgerMessage(proposal("0.0.1004"), at(20790)), pd: 20791, id: "decision:20791:0.0.1004" },
      set,
      payoutTriggerLedgerMessage(HOLDER, TX(5), "pre_assessment", 20793, at(20793)),
      allowanceLedgerMessage(HOLDER, 10_000_000_000n, "granted", TX(6), 20791, at(20791)),
      allowanceLedgerMessage(HOLDER, 0n, "revoked", TX(7), 20796, at(20796)),
      fee,
      collected,
      collected, // a repeat is not counted again
      refund,
      noMoney,
    ];
    const s = ledgerSections(replayLedger(records(messages)).entries);
    expect(s.decisionDays.map((d) => [d.period, d.individual, d.sets.map((x) => x.message.count)])).toEqual([
      [20791, 1, []],
      [20792, 0, [3]],
    ]);
    expect(s.payoutTriggers.map((p) => p.message.reason)).toEqual(["pre_assessment"]);
    expect(s.allowances.map((a) => [a.message.state, a.message.cap])).toEqual([
      ["granted", "10000000000"],
      ["revoked", "0"],
    ]);
    expect(s.collections.map((c) => c.sequence)).toEqual([7]);
    expect(s.corrections.map((c) => c.sequence)).toEqual([9, 10]);
    expect(s.fees).toHaveLength(1);
    expect(s.fees[0]).toMatchObject({ sequence: 6, collected: 5_000n, refunded: 1_500n });
    expect(describeLedgerMessage(refund)).toBe(
      `corrects ${collected.id}: wrong basis, refund 0.000015 HBAR, refund tx ${TX(3)}`,
    );
    expect(describeLedgerMessage(noMoney)).toContain("no refund amount");
  });
});
