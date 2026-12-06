import { describe, expect, it } from "vitest";
import { bytesToBase64, encodeLedgerMessage, replayLedger, type LedgerMessage } from "@restaker/core";
import {
  chooseTopic,
  consensusTime,
  describeLedgerMessage,
  fetchTopicMessages,
  firstPageUrl,
  hashscanTransactionUrl,
  hbarExact,
  nextPageUrl,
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
