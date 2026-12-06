import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { periodRoutes, startReplayServer, type ReplayServer } from "../test/replay-server.ts";
import { confirmLedgerMessage } from "./ledger-confirm.ts";
import { Mirror } from "./mirror/failover.ts";

/**
 * Real mainnet topic message (the mirror monitor's pinger on 0.0.368908, 2026-12-05): its
 * transaction record and the stored message, replayed byte for byte.
 */
const TX = "0.0.256009-1796486487-036000682";
const TOPIC = "0.0.368908";
const FIX = join(import.meta.dirname, "..", "..", "core", "test", "fixtures", "mainnet", "pd-20792");
const stored = JSON.parse(readFileSync(join(FIX, "hcs-message-1796486497.349050104.json"), "utf8")) as {
  message: string;
  running_hash: string;
};
const PAYLOAD = Buffer.from(stored.message, "base64").toString("utf8");

let server: ReplayServer;
beforeAll(async () => {
  server = await startReplayServer(periodRoutes(20792));
});
afterAll(() => server.close());
const mirror = () =>
  new Mirror([{ name: "replay", baseUrl: server.baseUrl }], { retry: { sleep: async () => undefined } });

describe("confirmLedgerMessage on a real mainnet topic message", () => {
  it("confirms with the sequence number, running hash and charged fee", async () => {
    expect(await confirmLedgerMessage(mirror(), TX, TOPIC, PAYLOAD)).toEqual({
      state: "confirmed",
      topicSeq: 25_411_858n,
      runningHash: Buffer.from(stored.running_hash, "base64").toString("hex"),
      consensusTimestamp: "1796486497.349050104",
      chargedFee: 620_999n,
    });
  });

  it("accepts the one-chunk info the SDK sends, and refuses a message split in several chunks", async () => {
    const withChunk = async (number: number, total: number) => {
      const routes = periodRoutes(20792);
      const path = "/api/v1/topics/messages/1796486497.349050104";
      const body = JSON.parse(routes.get(path) ?? "{}") as Record<string, unknown>;
      routes.set(path, JSON.stringify({ ...body, chunk_info: { number, total } }));
      const s = await startReplayServer(routes);
      try {
        const m = new Mirror([{ name: "replay", baseUrl: s.baseUrl }], {
          retry: { sleep: async () => undefined },
        });
        return await confirmLedgerMessage(m, TX, TOPIC, PAYLOAD);
      } finally {
        await s.close();
      }
    };
    expect((await withChunk(1, 1)).state).toBe("confirmed");
    expect(await withChunk(1, 2)).toEqual({ state: "mismatch", reason: "message was chunked (1 of 2)" });
  });

  it("reports a mismatch when the stored bytes differ from the payload", async () => {
    const r = await confirmLedgerMessage(mirror(), TX, TOPIC, `${PAYLOAD} `);
    expect(r).toEqual({ state: "mismatch", reason: "stored message differs from the payload" });
  });

  it("reports a mismatch when the transaction went to another topic", async () => {
    const r = await confirmLedgerMessage(mirror(), TX, "0.0.9000001", PAYLOAD);
    expect(r.state).toBe("mismatch");
  });

  it("returns not-found while the mirror does not know the transaction yet", async () => {
    const r = await confirmLedgerMessage(mirror(), "0.0.256009-1796486487-036000683", TOPIC, PAYLOAD);
    expect(r).toEqual({ state: "not-found" });
  });
});
