import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { Proposal } from "../allocator.ts";
import {
  allowanceLedgerMessage,
  checkLedgerSalt,
  correctionLedgerMessage,
  decisionId,
  decisionLedgerMessage,
  decisionLedgerMessages,
  decisionSetLedgerMessage,
  feeAssessedLedgerMessage,
  feeAssessmentId,
  feeCollectedLedgerMessage,
  feeRateString,
  holderKey,
  isHashedHolder,
  LedgerHolderSaltError,
  ledgerHolder,
  moveExecutedLedgerMessage,
  payoutTriggerLedgerMessage,
} from "./build.ts";
import { decisionSetRoot } from "./merkle.ts";
import { decodeLedgerMessage, encodeLedgerMessage, type LedgerMessage } from "./messages.ts";

/* CONSTRUCTED, NOT RECORDED: proposal values, holders and transaction IDs are placeholders. */
const AT = new Date("2026-12-05T00:01:00.000Z");
const SNAP = "13fbcd6967037a2788443b470091a555396b7950ec769b40fe98e0711a7f6b06";
const HASHED = `h:${"c".repeat(64)}`;
const TX = "0.0.10223690-1796428900-123456789";

function proposal(accountId: string): Proposal {
  return {
    clientId: `client-${accountId}`,
    accountId,
    fromNode: 3,
    fromRemoved: false,
    toNode: 21,
    stake: 1_000_000_000_000n,
    rateOld: 4_000n,
    rateNew: 5_400n,
    projectedDailyGain: 14_000_000n,
    forfeit: 40_000_000n,
    breakevenDays: 3n,
    algoVersion: "wf-v1.0.0",
    snapshotHash: SNAP,
    period: 20792,
  };
}

function roundTrip(m: LedgerMessage): void {
  const line = encodeLedgerMessage(m);
  expect(Buffer.byteLength(line)).toBeLessThan(1024);
  expect(m.id.length).toBeLessThanOrEqual(64);
  expect(decodeLedgerMessage(line)).toEqual(m);
}

describe("holder keys and ids", () => {
  it("keeps an account ID and cuts a salted hash to 32 hex digits", () => {
    expect(holderKey("0.0.10223690")).toBe("0.0.10223690");
    expect(holderKey(HASHED)).toBe(`h:${"c".repeat(32)}`);
    expect(() => holderKey("alice")).toThrow(RangeError);
    expect(decisionId(20792, HASHED)).toBe(`decision:20792:h:${"c".repeat(32)}`);
    expect(isHashedHolder(HASHED)).toBe(true);
    expect(isHashedHolder("0.0.10223690")).toBe(false);
  });
});

describe("ledgerHolder: the one holder hash", () => {
  const SALT = "test-salt-0123456789";

  it("is h: + the first 32 hex of HMAC-SHA256(salt, account ID), as node:crypto computes it", async () => {
    for (const id of ["0.0.10223690", "0.0.10928850", "0.0.1"]) {
      const expected = `h:${createHmac("sha256", SALT).update(id).digest("hex").slice(0, 32)}`;
      const got = await ledgerHolder(id, SALT, true);
      expect(got).toBe(expected);
      expect(got).toMatch(/^h:[0-9a-f]{32}$/);
      expect(holderKey(got)).toBe(got);
    }
  });

  it("publishes the account ID when the holder did not opt in, salt or not", async () => {
    expect(await ledgerHolder("0.0.10223690", SALT, false)).toBe("0.0.10223690");
    expect(await ledgerHolder("0.0.10223690", undefined, false)).toBe("0.0.10223690");
  });

  it("refuses to fall back to the account ID without a usable salt", async () => {
    await expect(ledgerHolder("0.0.10223690", undefined, true)).rejects.toThrow(LedgerHolderSaltError);
    await expect(ledgerHolder("0.0.10223690", "short", true)).rejects.toThrow(LedgerHolderSaltError);
    await expect(ledgerHolder("0.0.10223690", "short", false)).rejects.toThrow(/16/);
    expect(() => checkLedgerSalt("x".repeat(15))).toThrow(LedgerHolderSaltError);
    expect(() => checkLedgerSalt(SALT)).not.toThrow();
    await expect(ledgerHolder("alice", SALT, true)).rejects.toThrow(RangeError);
  });
});

describe("decision and decision_set", () => {
  it("maps an allocator proposal onto a decision message", () => {
    const m = decisionLedgerMessage(proposal("0.0.10223690"), AT);
    expect(m).toEqual({
      p: "restaker",
      v: 1,
      t: "decision",
      id: "decision:20792:0.0.10223690",
      pd: 20792,
      ts: AT.toISOString(),
      c: "0.0.10223690",
      from: 3,
      to: 21,
      b: "1000000000000",
      rFrom: "4000",
      rTo: "5400",
      gainDay: "14000000",
      forfeit: "40000000",
      snap: SNAP,
      algo: "wf-v1.0.0",
    });
    roundTrip(m);
    roundTrip(decisionLedgerMessage(proposal("0.0.10223690"), AT, HASHED));
  });

  it("publishes each decision up to the threshold and one root above it", async () => {
    const few = [1, 2, 3].map((i) => decisionLedgerMessage(proposal(`0.0.${i}`), AT));
    expect(await decisionLedgerMessages(few, 20792, AT)).toEqual(few);

    const many = Array.from({ length: 51 }, (_, i) => decisionLedgerMessage(proposal(`0.0.${100 + i}`), AT));
    const [set] = await decisionLedgerMessages(many, 20792, AT);
    expect(set).toMatchObject({
      t: "decision_set",
      id: "decision_set:20792",
      count: 51,
      algo: "wf-v1.0.0",
      root: (await decisionSetRoot(many)).root,
    });
    if (set) roundTrip(set);
  });

  it("refuses an empty set, a decision of another day or mixed algorithm versions", async () => {
    const d = decisionLedgerMessage(proposal("0.0.1"), AT);
    await expect(decisionSetLedgerMessage([], 20792, AT)).rejects.toThrow(RangeError);
    await expect(decisionSetLedgerMessage([d], 20793, AT)).rejects.toThrow(/period/);
    const other = { ...decisionLedgerMessage(proposal("0.0.2"), AT), algo: "wf-v1.0.1" };
    await expect(decisionSetLedgerMessage([d, other], 20792, AT)).rejects.toThrow(/algorithm/);
  });
});

describe("move, trigger and allowance messages", () => {
  it("builds move_executed with the reconciler's id pattern, also for a hashed holder", () => {
    const dec = "q0vPZ3bJb8m4b0XHk2r1Vw"; // an opaque proposal ID
    const m = moveExecutedLedgerMessage({ holder: HASHED, from: 3, to: 21, tx: TX, dec }, 20792, AT);
    expect(m.id).toBe(`move_executed:${dec}`);
    roundTrip(m);
  });

  it("omits the transaction ID for a hashed holder: it starts with their account", () => {
    const dec = "q0vPZ3bJb8m4b0XHk2r1Vw";
    const hashed = moveExecutedLedgerMessage({ holder: HASHED, from: 3, to: 21, tx: TX, dec }, 20792, AT);
    expect("tx" in hashed).toBe(false);
    expect(encodeLedgerMessage(hashed)).not.toContain("0.0.10223690");
    const plain = moveExecutedLedgerMessage(
      { holder: "0.0.10223690", from: 3, to: 21, tx: TX, dec },
      20792,
      AT,
    );
    expect(plain.tx).toBe(TX);
    roundTrip(plain);
    expect(() =>
      moveExecutedLedgerMessage({ holder: HASHED, from: 3, to: 21, tx: "nope", dec }, 20792, AT),
    ).toThrow(RangeError);
  });

  it("decodes an earlier move_executed (with tx) exactly as before", () => {
    const line =
      `{"p":"restaker","v":1,"id":"move_executed:p-20","pd":20792,"ts":"2026-12-05T00:01:00.000Z",` +
      `"t":"move_executed","c":"0.0.10223690","from":3,"to":21,"tx":"${TX}","dec":"p-20"}`;
    const m = decodeLedgerMessage(line);
    expect(m).toMatchObject({ t: "move_executed", tx: TX, dec: "p-20" });
    expect(encodeLedgerMessage(m)).toBe(line);
  });

  it("builds payout_trigger and allowance keyed by their transaction", () => {
    const t = payoutTriggerLedgerMessage("0.0.10223690", TX, "pre_assessment", 20792, AT);
    expect(t.id).toBe(`payout_trigger:${TX}`);
    roundTrip(t);
    const a = allowanceLedgerMessage("0.0.10223690", 500_000_000_000n, "granted", TX, 20792, AT);
    expect(a).toMatchObject({ id: `allowance:${TX}`, cap: "500000000000", state: "granted" });
    roundTrip(a);
    expect(() => allowanceLedgerMessage("0.0.1", 5n, "revoked", TX, 20792, AT)).toThrow(RangeError);
    expect(() => allowanceLedgerMessage("0.0.1", 0n, "revoked", "not-a-tx", 20792, AT)).toThrow(RangeError);
  });
});

describe("fees and corrections", () => {
  const assessment = {
    periodFrom: 20793,
    periodTo: 20822,
    extra: 160_158_306_000n,
    forfeitNet: 0n,
    basis: 160_158_306_000n,
    fee: 24_023_745_900n,
    excluded: [],
  };

  it("writes the fee rate from basis points", () => {
    expect(feeRateString(1_500n)).toBe("0.15");
    expect(feeRateString(1_250n)).toBe("0.125");
    expect(feeRateString(10_000n)).toBe("1");
    expect(feeRateString(0n)).toBe("0");
  });

  it("keys an assessment per holder and month, and the collection per pull", () => {
    expect(feeAssessmentId("0.0.10223690", 20823)).toBe("fee_assessed:0.0.10223690:2027-01");
    expect(feeAssessmentId("0.0.10223690", 20849)).toBe("fee_assessed:0.0.10223690:2027-01"); // Jan 31
    expect(feeAssessmentId("0.0.10223690", 20850)).toBe("fee_assessed:0.0.10223690:2027-02"); // Feb 1
    const a = feeAssessedLedgerMessage(HASHED, assessment, [SNAP, SNAP], 20823, AT);
    expect(a).toMatchObject({
      rate: "0.15",
      fee: "24023745900",
      extra: "160158306000",
      pdFrom: 20793,
      pdTo: 20822,
    });
    roundTrip(a);
    const c = feeCollectedLedgerMessage(HASHED, 24_023_745_900n, TX, a.id, 20823, AT);
    expect(c).toMatchObject({ id: `fee_collected:${TX}`, asm: a.id, fee: "24023745900" });
    roundTrip(c);
    expect(() => feeCollectedLedgerMessage(HASHED, 0n, TX, a.id, 20823, AT)).toThrow(RangeError);
    expect(() => feeAssessedLedgerMessage(HASHED, { ...assessment, fee: -1n }, [], 20823, AT)).toThrow(
      RangeError,
    );
  });

  it("fee_assessed may name the snapshot periods its basis covers; older messages decode unchanged", () => {
    const ranged = feeAssessedLedgerMessage(HASHED, assessment, [SNAP], 20823, AT, 1500n, {
      from: 20793,
      to: 20823,
    });
    expect(ranged).toMatchObject({ basisFrom: 20793, basisTo: 20823 });
    roundTrip(ranged);
    const plain = feeAssessedLedgerMessage(HASHED, assessment, [SNAP], 20823, AT);
    expect("basisFrom" in plain || "basisTo" in plain).toBe(false);
    const line = encodeLedgerMessage(plain);
    expect(encodeLedgerMessage(decodeLedgerMessage(line))).toBe(line);
    expect(() =>
      feeAssessedLedgerMessage(HASHED, assessment, [SNAP], 20823, AT, 1500n, { from: 20824, to: 20823 }),
    ).toThrow(RangeError);
  });

  it("builds a correction with and without a refund amount; old corrections decode unchanged", () => {
    const withRefund = correctionLedgerMessage(`fee_collected:${TX}`, "wrong basis", TX, 20830, AT, 1_000n);
    expect(withRefund).toMatchObject({ id: `correction:${TX}`, amt: "1000" });
    roundTrip(withRefund);
    const without = correctionLedgerMessage("snapshot:20792", "typo", TX, 20830, AT);
    expect("amt" in without).toBe(false);
    roundTrip(without);
    expect(() => correctionLedgerMessage("x", "r", TX, 20830, AT, 0n)).toThrow(RangeError);
  });
});
