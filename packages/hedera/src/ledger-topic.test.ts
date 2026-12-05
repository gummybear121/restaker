import { PrivateKey, PublicKey } from "@hiero-ledger/sdk";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { periodRoutes, startReplayServer, type ReplayServer } from "../test/replay-server.ts";
import { checkLedgerTopic } from "./ledger-topic.ts";
import { Mirror } from "./mirror/failover.ts";

/** Three real mainnet topics, replayed byte for byte (fixtures pd-20792/topic-*.json). */
let server: ReplayServer;
beforeAll(async () => {
  server = await startReplayServer(periodRoutes(20792));
});
afterAll(() => server.close());
const mirror = () =>
  new Mirror([{ name: "replay", baseUrl: server.baseUrl }], { retry: { sleep: async () => undefined } });

// 0.0.10978349: no admin key, Ed25519 submit key, no fees
const KEY_349 = PublicKey.fromStringED25519(
  "6b120057656c8f769328ea928912af3efba505d278c3a71fedd2a1ddb5e4c8a3",
).toStringDer();
const MEMO_349 = "sixty-hz keeper-log v3 keeper 8b49f77d7a5d63e9 grid US Eastern Interconnection 60Hz";

describe("checkLedgerTopic on real mainnet topics", () => {
  it("passes a topic with no admin key, the expected submit key and no fees", async () => {
    expect(await checkLedgerTopic(mirror(), "0.0.10978349", KEY_349, MEMO_349)).toEqual({
      ok: true,
      problems: [],
    });
  });

  it("flags the plan memo and a different submit key", async () => {
    const other = PrivateKey.generateED25519().publicKey.toStringDer();
    const r = await checkLedgerTopic(mirror(), "0.0.10978349", other);
    expect(r.ok).toBe(false);
    expect(r.problems).toEqual([
      "submit key is not the ledger key",
      `memo is "${MEMO_349}", expected "restaker:ledger:v1"`,
    ]);
  });

  it("flags an admin key (0.0.368908, the mirror monitor's topic)", async () => {
    const r = await checkLedgerTopic(mirror(), "0.0.368908", KEY_349);
    expect(r.problems).toContain("has an admin key (ED25519)");
  });

  it("compares ECDSA submit keys exactly (0.0.10978503)", async () => {
    const ecdsa = PublicKey.fromStringECDSA(
      "02cf1ed96576484e88d43bf5aae784cb11966531893c7873e875f3db7e16b59999",
    ).toStringDer();
    const r = await checkLedgerTopic(mirror(), "0.0.10978503", ecdsa);
    expect(r.problems.some((p) => p.includes("submit key"))).toBe(false);
  });
});
