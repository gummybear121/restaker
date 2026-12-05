import { PrivateKey } from "@hiero-ledger/sdk";
import type { HcsFee, OutboxRow, SubmittedRow } from "@restaker/db";
import { inspectLedgerMessage, type LedgerConfirmation } from "@restaker/hedera";
import { describe, expect, it } from "vitest";
import { EXPIRY_GRACE_S, runLedgerWriter, VALID_DURATION_S, type OutboxStore } from "./ledger-writer.ts";

const LINE = '{"p":"restaker","v":1,"id":"snapshot:20792","pd":20792}';

/** The outbox state machine of packages/db/src/outbox.ts, in memory (that file has live DB tests). */
function memoryOutbox(rows: OutboxRow[], race = false) {
  const state = new Map(rows.map((r) => [r.msgId, { ...r, state: "pending", tx: "", seq: 0n }]));
  const fees: HcsFee[] = [];
  const store: OutboxStore = {
    pending: async () => [...state.values()].filter((r) => r.state === "pending"),
    submitted: async () =>
      [...state.values()]
        .filter((r) => r.state === "submitted")
        .map((r): SubmittedRow => ({ msgId: r.msgId, payload: r.payload, submittedTx: r.tx })),
    markSubmitted: async (id, tx) => {
      const r = state.get(id);
      if (race || r?.state !== "pending") return false;
      Object.assign(r, { state: "submitted", tx });
      return true;
    },
    markConfirmed: async (id, seq, _hash, fee) => {
      const r = state.get(id);
      if (r?.state !== "submitted") return false;
      Object.assign(r, { state: "confirmed", seq });
      fees.push(fee);
      return true;
    },
    requeue: async (id, tx) => {
      const r = state.get(id);
      if (r?.state !== "submitted" || r.tx !== tx) return false;
      Object.assign(r, { state: "pending", tx: "" });
      return true;
    },
  };
  return { store, state, fees };
}

const key = PrivateKey.generateED25519();
const T0 = Date.parse("2026-12-05T16:00:00Z");

function setup(opts: { race?: boolean; sendFails?: boolean; confirm?: LedgerConfirmation["state"] } = {}) {
  const outbox = memoryOutbox([{ msgId: "snapshot:20792", payload: LINE }], opts.race);
  const sent: Uint8Array[] = [];
  let clock = T0;
  const deps = {
    outbox: outbox.store,
    topicId: "0.0.9000001",
    payer: "0.0.9000002",
    submitNodeAccountId: "0.0.3",
    signer: { publicKey: key.publicKey.toStringDer(), sign: async (b: Uint8Array) => key.sign(b) },
    send: async (b: Uint8Array) => {
      if (opts.sendFails) throw new Error("UNAVAILABLE");
      sent.push(b);
    },
    confirm: async (): Promise<LedgerConfirmation> => {
      switch (opts.confirm ?? "confirmed") {
        case "confirmed":
          return {
            state: "confirmed",
            topicSeq: 1n,
            runningHash: "ab".repeat(48),
            consensusTimestamp: "1796486497.349050104",
            chargedFee: 620_999n,
          };
        case "failed":
          return { state: "failed", result: "INVALID_SIGNATURE" };
        case "mismatch":
          return { state: "mismatch", reason: "stored message differs from the payload" };
        default:
          return { state: "not-found" };
      }
    },
    now: () => new Date(clock),
  };
  return { deps, outbox, sent, advance: (s: number) => (clock += s * 1000) };
}

describe("runLedgerWriter", () => {
  it("records the transaction ID, sends signed bytes, then confirms on the next run", async () => {
    const s = setup();
    const first = await runLedgerWriter(s.deps);
    expect(first.submitted).toEqual([{ msgId: "snapshot:20792", tx: "0.0.9000002-1796486395-000000000" }]);
    expect(s.sent).toHaveLength(1);
    const v = inspectLedgerMessage(s.sent[0] ?? new Uint8Array());
    expect(v.message).toBe(LINE);
    expect(v.signedBy(key.publicKey.toStringDer())).toBe(true);

    const second = await runLedgerWriter(s.deps);
    expect(second.confirmed).toEqual([{ msgId: "snapshot:20792", topicSeq: 1n, chargedFee: 620_999n }]);
    expect(second.submitted).toEqual([]);
    expect(s.outbox.state.get("snapshot:20792")?.state).toBe("confirmed");
    // The fee is the mirror's charged fee, booked to the consensus day (1796486497 → 2026-12-05)
    expect(s.outbox.fees).toEqual([
      { txId: "0.0.9000002-1796486395-000000000", amount: 620_999n, pd: 20792 },
    ]);
  });

  it("after a failed send, waits out the valid window, then re-signs under a new ID", async () => {
    const s = setup({ sendFails: true, confirm: "not-found" });
    const first = await runLedgerWriter(s.deps);
    expect(first.problems[0]?.detail).toMatch(/send failed/);
    const tx1 = first.submitted[0]?.tx;

    s.advance(VALID_DURATION_S); // still inside window + grace: the transaction could yet land
    expect((await runLedgerWriter(s.deps)).waiting).toEqual(["snapshot:20792"]);

    s.advance(EXPIRY_GRACE_S);
    const late = await runLedgerWriter(s.deps);
    expect(late.requeued).toEqual(["snapshot:20792"]);
    expect(late.submitted).toHaveLength(1);
    expect(late.submitted[0]?.tx).not.toBe(tx1);
  });

  it.each(["failed", "mismatch"] as const)("reports a %s submission and never resubmits it", async (c) => {
    const s = setup({ confirm: c });
    await runLedgerWriter(s.deps);
    s.advance(VALID_DURATION_S + EXPIRY_GRACE_S + 1);
    const r = await runLedgerWriter(s.deps);
    expect(r.problems).toHaveLength(1);
    expect(r.requeued).toEqual([]);
    expect(s.sent).toHaveLength(1);
    expect(s.outbox.state.get("snapshot:20792")?.state).toBe("submitted");
  });

  it("sends nothing when another writer claimed the row first", async () => {
    const s = setup({ race: true });
    const r = await runLedgerWriter(s.deps);
    expect(r.submitted).toEqual([]);
    expect(s.sent).toEqual([]);
  });
});
