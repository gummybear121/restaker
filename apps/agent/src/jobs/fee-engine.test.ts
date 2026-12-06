import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PrivateKey } from "@hiero-ledger/sdk";
import { decodeLedgerMessage, merkleRoot, parseDec, periodStartSeconds } from "@restaker/core";
import type { FeeAssessmentRow, FeeClientRow, FeeCollectionRow, FeeMove, PullFee } from "@restaker/db";
import { feeTxSeconds, KillSwitchError } from "@restaker/db";
import type { ArchivedFile, FeePullConfirmation, LedgerSigner } from "@restaker/hedera";
import {
  accountPath,
  allowancePath,
  fetchCryptoAllowance,
  inspectFeeTransfer,
  Mirror,
  sha256Hex,
  snapshotDigest,
} from "@restaker/hedera";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { FileArchive } from "../archive/file-archive.ts";
import {
  archiveSnapshotSource,
  balanceAtPath,
  basisRoot,
  mirrorAccountSource,
  mirrorBalanceSource,
  previousMonth,
  runFeeEngine,
  SHADOW_NOTE,
  type FeeEngineDeps,
  type FeeEngineStore,
} from "./fee-engine.ts";
import { saltedHolderRef } from "./reconcile.ts";

/**
 * Real data: the archived mainnet snapshot of period 20792 (node 20 published 2,401 tinybar per HBAR,
 * node 5 4,417, node 49 4,967; node 8 is removed), replayed as the snapshots of the periods the month
 * needs (only the period timestamps are shifted, so each day has its own archive digest), and the real
 * mirror balance history of 0.0.10928850 (a whale staked to node 20) at the starts of periods 20785
 * (read 2026-12-06), 20786 and 20787 (apps/agent/test/fixtures/rate-oracle). Mirror reads go through the
 * real Mirror and parsers with an injected fetch.
 */
const FX = join(import.meta.dirname, "../../../../packages/core/test/fixtures/mainnet/pd-20792");
// Real /balances responses for the holder at 00:00 UTC of 20786 and 20787 (recorded 2026-12-05).
const BAL = join(import.meta.dirname, "../../test/fixtures/balances");
const HOLDER = "0.0.10928850";
const AGENT = "0.0.9000002";
/** 2026-12-01 03:00 UTC (period 20788): the run assesses November, periods 20758..20787. */
const NOW = new Date("2026-12-01T03:00:00Z");
const NOV = { from: 20_758, to: 20_787 };
/** Moved on 2026-11-28 (D = 20785): first rewarded period 20786, so 20786 and 20787 are charged. */
const D = 20_785;
const BALANCE_20785 = `{"timestamp":"1795823455.421986662","balances":[{"account":"0.0.10928850","balance":78903389917947108,"tokens":[]}],"links":{"next":null}}`;

/** Whole HBAR at the starts of 20785, 20786, 20787 (from the three balance readings). */
const HBAR = { 20785: 789_033_899n, 20786: 789_494_950n, 20787: 789_514_001n };
/** Removed node 8 → node 20: extra = (789,494,950 + 789,514,001) × 2,401; fee = 15%, rounded down. */
const EXTRA_A = (HBAR[20786] + HBAR[20787]) * 2_401n;
const FEE_A = (EXTRA_A * 1_500n) / 10_000n;

const SHIFT_FROM = String(periodStartSeconds(20_792));
const SHIFT_TO = String(periodStartSeconds(20_793));

function archivePeriod(archive: FileArchive, p: number): void {
  const files: ArchivedFile[] = ["network-stake.json", "network-nodes-1.json", "network-nodes-2.json"].map(
    (name) => {
      const text = readFileSync(join(FX, name), "utf8")
        .replaceAll(SHIFT_FROM, String(periodStartSeconds(p)))
        .replaceAll(SHIFT_TO, String(periodStartSeconds(p + 1)));
      return {
        name,
        url: `https://mainnet-public.mirrornode.hedera.com/api/v1/network/${name}`,
        source: "fixture pd-20792, period shifted",
        fetchedAt: "2026-12-05T14:03:01Z",
        sha256: sha256Hex(text),
        text,
      };
    },
  );
  archive.writeSnapshot(p, snapshotDigest(files), files);
}

let dir: string;
let archive: FileArchive;
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "restaker-fee-engine-"));
  archive = new FileArchive(dir);
  for (let p = NOV.from + 1; p <= NOV.to + 1; p++) archivePeriod(archive, p);
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

/** Mirror with an injected fetch: path → body; anything else is a 404. */
function fakeMirror(bodies: Map<string, string>): Mirror {
  const fetchFn = (async (input: string | URL | Request) => {
    const url = new URL(String(input));
    const body = bodies.get(url.pathname + url.search);
    return new Response(body ?? `{"_status":{"messages":[{"message":"Not found"}]}}`, {
      status: body === undefined ? 404 : 200,
    });
  }) as typeof fetch;
  return new Mirror([{ name: "fake", baseUrl: "https://mirror.invalid" }], {
    fetch: fetchFn,
    retry: { sleep: async () => undefined, maxAttempts: 1 },
  });
}

const allowanceBody = (remaining: bigint, granted = remaining) =>
  JSON.stringify({
    allowances: [
      {
        amount: "__R__",
        amount_granted: "__G__",
        owner: HOLDER,
        spender: AGENT,
        timestamp: { from: "1795800000.000000000", to: null },
      },
    ],
    links: { next: null },
  })
    .replace('"__R__"', remaining.toString())
    .replace('"__G__"', granted.toString());

function mirrorBodies(over: { stakedNode?: number; allowance?: bigint | null } = {}): Map<string, string> {
  let acct = readFileSync(join(FX, `account-${HOLDER}.json`), "utf8");
  if (over.stakedNode !== undefined)
    acct = acct.replace('"staked_node_id":20', `"staked_node_id":${over.stakedNode}`);
  const m = new Map([
    [accountPath(HOLDER), acct],
    [balanceAtPath(HOLDER, 20_785), BALANCE_20785],
    [balanceAtPath(HOLDER, 20_786), readFileSync(join(BAL, `${HOLDER}-20786.json`), "utf8")],
    [balanceAtPath(HOLDER, 20_787), readFileSync(join(BAL, `${HOLDER}-20787.json`), "utf8")],
  ]);
  const allowance = over.allowance === undefined ? 1_000_000_000_000n : over.allowance;
  m.set(
    allowancePath(HOLDER, AGENT),
    allowance === null
      ? `{"allowances":[],"links":{"next":null}}`
      : allowanceBody(allowance, 1_000_000_000_000n),
  );
  return m;
}

/** The fee-store semantics of packages/db (which has live DB tests), in memory. */
class MemoryFeeStore implements FeeEngineStore {
  clientRows: FeeClientRow[] = [];
  assessments = new Map<string, FeeAssessmentRow>();
  collections = new Map<string, FeeCollectionRow & { accountId: string }>();
  outbox = new Map<string, string>();
  costs = new Map<string, PullFee>();
  pullsOn = true;

  async clients() {
    return this.clientRows;
  }
  async recordAssessment(row: FeeAssessmentRow, ledger: { msgId: string; payload: string }) {
    const same = this.assessments.get(row.id);
    if (same) return JSON.stringify(same, big) === JSON.stringify(row, big) ? "duplicate" : "conflict";
    if ([...this.assessments.values()].some((a) => a.accountId === row.accountId && a.pdTo >= row.pdFrom))
      return "month-assessed";
    if (this.outbox.has(ledger.msgId)) return "ledger-conflict";
    this.assessments.set(row.id, row);
    this.outbox.set(ledger.msgId, ledger.payload);
    return "recorded";
  }
  async assessmentForMonth(accountId: string, month: { from: number; to: number }) {
    return [...this.assessments.values()].find(
      (a) => a.accountId === accountId && a.pdFrom <= month.to && a.pdTo >= month.from,
    );
  }
  async collection(id: string) {
    return this.collections.get(id);
  }
  async lastPullAt(accountId: string) {
    const ts = [...this.collections.values()]
      .filter((c) => c.accountId === accountId && c.method === "allowance")
      .map((c) => feeTxSeconds(c.txId));
    return ts.length ? Math.max(...ts) : undefined;
  }
  async assertPullsEnabled() {
    if (!this.pullsOn)
      throw new KillSwitchError({
        key: "fee_pulls",
        enabled: false,
        reason: "test",
        changedAt: NOW,
        changedBy: "op",
      });
  }
  async recordPull(
    row: { assessmentId: string; accountId: string; txId: string; amount: bigint },
    days: number,
  ) {
    const a = this.assessments.get(row.assessmentId);
    if (!a || a.accountId !== row.accountId) return "no-assessment" as const;
    const c = this.collections.get(row.assessmentId);
    if (c) return c.txId === row.txId ? ("duplicate" as const) : ("already-collected" as const);
    if (row.amount <= 0n || row.amount > a.fee) return "over-assessed" as const;
    const last = await this.lastPullAt(row.accountId);
    if (last !== undefined && last > feeTxSeconds(row.txId) - days * 86_400) return "within-window" as const;
    this.collections.set(row.assessmentId, {
      assessmentId: row.assessmentId,
      accountId: row.accountId,
      txId: row.txId,
      amount: row.amount,
      method: "allowance",
      result: "PENDING",
    });
    return "recorded" as const;
  }
  async pendingPulls() {
    return [...this.collections.values()]
      .filter((c) => c.result === "PENDING")
      .map((c) => ({
        ...c,
        optHashInLedger: this.clientRows.find((r) => r.accountId === c.accountId)?.optHashInLedger ?? false,
      }));
  }
  private byTx(txId: string) {
    return [...this.collections.values()].find((c) => c.txId === txId);
  }
  async markPullConfirmed(
    txId: string,
    amount: bigint,
    fee: PullFee,
    ledger: { msgId: string; payload: string },
  ) {
    const c = this.byTx(txId);
    if (!c || c.result !== "PENDING" || amount > c.amount) return "not-pending" as const;
    c.result = "SUCCESS";
    c.amount = amount;
    this.costs.set(`hedera_fee:${txId}`, fee);
    this.outbox.set(ledger.msgId, ledger.payload);
    return "marked" as const;
  }
  async markPullFailed(txId: string, result: string, fee: PullFee) {
    const c = this.byTx(txId);
    if (!c || c.result !== "PENDING") return false;
    c.result = result;
    c.amount = 0n;
    this.costs.set(`hedera_fee:${txId}`, fee);
    return true;
  }
  async dropPull(txId: string) {
    const c = this.byTx(txId);
    if (!c || c.result !== "PENDING") return false;
    this.collections.delete(c.assessmentId);
    return true;
  }
  async openInvoices() {
    return [...this.assessments.values()]
      .filter((a) => a.fee > 0n && !this.collections.has(a.id))
      .filter((a) => this.clientRows.find((c) => c.accountId === a.accountId)?.walletKind === "ledger")
      .map((a) => ({
        assessmentId: a.id,
        accountId: a.accountId,
        optHashInLedger: false,
        fee: a.fee,
        pdTo: a.pdTo,
      }));
  }
  async recordInvoicePayment(
    p: { assessmentId: string; txId: string; amount: bigint },
    ledger: { msgId: string; payload: string },
  ) {
    const a = this.assessments.get(p.assessmentId);
    if (!a || p.amount > a.fee) return "over-assessed" as const;
    if (this.collections.has(p.assessmentId)) return "already-collected" as const;
    this.collections.set(p.assessmentId, {
      ...p,
      accountId: a.accountId,
      method: "invoice",
      result: "SUCCESS",
    });
    this.outbox.set(ledger.msgId, ledger.payload);
    return "recorded" as const;
  }
}
const big = (_: string, v: unknown) => (typeof v === "bigint" ? v.toString() : v);

const MOVE: FeeMove = {
  proposalId: `${D}:${HOLDER}`,
  fromNode: 8,
  toNode: 20,
  confirmedPd: D,
  stake: 78_903_389_917_947_108n,
  rFrom: 0n,
  rTo: 2_401n,
};
const clientRow = (over: Partial<FeeClientRow> = {}): FeeClientRow => ({
  accountId: HOLDER,
  walletKind: "hashpack",
  optHashInLedger: false,
  status: "active",
  allowanceCap: 1_000_000_000_000n,
  move: MOVE,
  ...over,
});

interface Harness {
  deps: FeeEngineDeps;
  store: MemoryFeeStore;
  sent: Uint8Array[];
  signs: { n: number };
  confirmations: Map<string, FeePullConfirmation>;
  key: PrivateKey;
}

function harness(
  over: { client?: Partial<FeeClientRow>; mirror?: Parameters<typeof mirrorBodies>[0] } = {},
): Harness {
  const store = new MemoryFeeStore();
  store.clientRows = [clientRow(over.client)];
  const mirror = fakeMirror(mirrorBodies(over.mirror));
  const key = PrivateKey.generateED25519();
  const signs = { n: 0 };
  const signer: LedgerSigner = {
    publicKey: key.publicKey.toStringDer(),
    sign: async (body) => {
      signs.n++;
      return key.sign(body);
    },
  };
  const sent: Uint8Array[] = [];
  const confirmations = new Map<string, FeePullConfirmation>();
  const deps: FeeEngineDeps = {
    store,
    snapshots: archiveSnapshotSource(archive),
    balanceAt: mirrorBalanceSource(mirror),
    account: mirrorAccountSource(mirror),
    allowance: (owner, spender) => fetchCryptoAllowance(mirror, owner, spender),
    holderRef: saltedHolderRef("fee-engine-test-salt"),
    agent: AGENT,
    collect: {
      signer,
      submitNodeAccountId: "0.0.3",
      send: async (bytes) => {
        sent.push(bytes);
      },
      confirm: async (txId) => confirmations.get(txId) ?? { state: "not-found" },
    },
  };
  return { deps, store, sent, signs, confirmations, key };
}

const digest = (p: number) => archive.manifest(p).sha256;

describe("previousMonth", () => {
  it("is the calendar month before the run's period", () => {
    expect(previousMonth(20_788)).toEqual({ from: 20_758, to: 20_787, label: "2026-11" });
    expect(previousMonth(20_819)).toEqual({ from: 20_788, to: 20_818, label: "2026-12" }); // 2027-01-01
    expect(previousMonth(20_787)).toEqual({ from: 20_727, to: 20_757, label: "2026-10" }); // 2026-11-30
  });
});

describe("runFeeEngine on testnet (real archived rates, real balance history)", () => {
  it("assesses November from the archive and the mirror, publishes it, then pulls through the allowance", async () => {
    const h = harness();
    const r = await runFeeEngine(h.deps, { now: NOW, network: "testnet" });
    expect(r).toMatchObject({
      period: 20_788,
      mode: "live",
      month: "2026-11",
      monthFrom: 20_758,
      monthTo: 20_787,
    });
    expect(r.problems).toEqual([]);
    const basisHashes = [digest(20_786), digest(20_787), digest(20_788)];
    expect(r.assessed).toEqual([
      {
        accountId: HOLDER,
        holder: HOLDER,
        assessmentId: "fee_assessed:0.0.10928850:2026-11",
        pdFrom: 20_786,
        pdTo: 20_787,
        periods: 2,
        extra: EXTRA_A,
        forfeitNet: 0n, // node 8 is removed: nothing was forfeited
        fee: FEE_A,
        basisHashes,
        basisRoot: await merkleRoot(basisHashes),
        stored: "recorded",
      },
    ]);
    expect(FEE_A).toBe(568_680_073_702n);
    expect(new Set(basisHashes).size).toBe(3);

    // The stored row and the queued fee_assessed message.
    const id = "fee_assessed:0.0.10928850:2026-11";
    expect(h.store.assessments.get(id)).toMatchObject({ fee: FEE_A, extra: EXTRA_A, basisHashes });
    const msg = decodeLedgerMessage(h.store.outbox.get(id) ?? "");
    expect(msg).toMatchObject({
      t: "fee_assessed",
      c: HOLDER,
      pd: 20_787,
      pdFrom: 20_786,
      pdTo: 20_787,
      extra: EXTRA_A.toString(),
      forfeitNet: "0",
      rate: "0.15",
      fee: FEE_A.toString(),
      basis: [await basisRoot(basisHashes)],
      basisFrom: 20_786,
      basisTo: 20_788,
    });

    // The pull: the full fee, approved debit from the holder, signed by the agent only, recorded first.
    expect(r.pulled).toEqual([
      {
        accountId: HOLDER,
        assessmentId: id,
        txId: `${AGENT}-1796093995-000000000`,
        amount: FEE_A,
        limitedBy: [],
      },
    ]);
    expect(h.sent).toHaveLength(1);
    const v = inspectFeeTransfer(h.sent[0] as Uint8Array);
    expect(v.payer).toBe(AGENT);
    expect(v.memo).toBe(`restaker:fee:${id}`);
    expect(v.transfers).toEqual(
      expect.arrayContaining([
        { account: HOLDER, amount: -FEE_A, approved: true },
        { account: AGENT, amount: FEE_A, approved: false },
      ]),
    );
    expect(v.signedBy(h.key.publicKey.toStringDer())).toBe(true);
    expect(h.store.collections.get(id)).toMatchObject({ result: "PENDING", amount: FEE_A });

    // Next run: the mirror shows the pull; fee_collected is queued and the charged fee booked.
    const txId = `${AGENT}-1796093995-000000000`;
    h.confirmations.set(txId, {
      state: "confirmed",
      amount: FEE_A,
      chargedFee: 1_012_345n,
      consensusTimestamp: "1796094001.000000001",
    });
    const r2 = await runFeeEngine(h.deps, { now: new Date(NOW.getTime() + 3_600_000), network: "testnet" });
    expect(r2.confirmed).toEqual([{ accountId: HOLDER, txId, amount: FEE_A, chargedFee: 1_012_345n }]);
    expect(h.store.costs.get(`hedera_fee:${txId}`)).toEqual({ amount: 1_012_345n, pd: 20_788 });
    expect(decodeLedgerMessage(h.store.outbox.get(`fee_collected:${txId}`) ?? "")).toMatchObject({
      t: "fee_collected",
      c: HOLDER,
      fee: FEE_A.toString(),
      tx: txId,
      asm: id,
      pd: 20_788,
    });
    // Idempotent per (holder, month): the re-run re-derives the same assessment and pulls nothing.
    expect(r2.assessed[0]?.stored).toBe("duplicate");
    expect(r2.pulled).toEqual([]);
    expect(r2.notPulled).toEqual([
      { accountId: HOLDER, assessmentId: id, reason: "already-collected", detail: `${txId} SUCCESS` },
    ]);
    expect(h.sent).toHaveLength(1);
  });

  it("nets the forfeited move day in the first assessment and never charges a negative basis", async () => {
    // Node 5 (4,417) → node 49 (4,967): +550 a day on 789M HBAR for two days is less than the forfeited
    // day at 4,417, so the first month's fee is 0.
    const h = harness({
      client: { move: { ...MOVE, fromNode: 5, toNode: 49, rFrom: 4_417n, rTo: 4_967n } },
      mirror: { stakedNode: 49 },
    });
    const r = await runFeeEngine(h.deps, { now: NOW, network: "testnet" });
    const extra = (HBAR[20786] + HBAR[20787]) * 550n;
    expect(r.assessed[0]).toMatchObject({
      extra,
      forfeitNet: HBAR[20785] * 4_417n,
      fee: 0n,
      stored: "recorded",
    });
    expect(r.notPulled).toEqual([expect.objectContaining({ reason: "zero-fee" })]);
    expect(h.signs.n).toBe(0);
  });

  it("charges only the months inside the 12-month horizon, with no forfeit after the first month", async () => {
    // Real balance at 20786 standing in for every day of November.
    const steady = async () => 78_949_495_048_965_622n;
    const run = async (d: number) => {
      const h = harness({ client: { move: { ...MOVE, confirmedPd: d } } });
      return runFeeEngine({ ...h.deps, balanceAt: steady }, { now: NOW, network: "testnet", dryRun: true });
    };
    const whole = await run(20_700); // first period 20701, long before November: the full month, no forfeit
    expect(whole.assessed[0]).toMatchObject({
      pdFrom: 20_758,
      pdTo: 20_787,
      periods: 30,
      forfeitNet: 0n,
      extra: 30n * HBAR[20786] * 2_401n,
      stored: "dry-run",
    });
    expect(whole.assessed[0]?.basisHashes).toHaveLength(30);
    const ending = await run(20_405); // first period 20406: the horizon's last period is 20770
    expect(ending.assessed[0]).toMatchObject({ pdFrom: 20_758, pdTo: 20_770, periods: 13 });
    expect((await run(20_000)).skipped).toEqual([{ accountId: HOLDER, reason: "horizon-ended" }]);
    expect((await run(20_787)).skipped).toEqual([{ accountId: HOLDER, reason: "move-after-month" }]);
  });

  it("limits the pull to the remaining allowance and never above the assessed fee", async () => {
    const h = harness({ mirror: { allowance: 100_000_000_000n } });
    const r = await runFeeEngine(h.deps, { now: NOW, network: "testnet" });
    expect(r.pulled).toEqual([
      expect.objectContaining({ amount: 100_000_000_000n, limitedBy: ["remaining-allowance"] }),
    ]);
    expect(inspectFeeTransfer(h.sent[0] as Uint8Array).transfers).toEqual(
      expect.arrayContaining([{ account: HOLDER, amount: -100_000_000_000n, approved: true }]),
    );
  });

  it("no allowance or balance lets a signed pull exceed the assessed fee or the remaining allowance", async () => {
    const allowances = [1n, 7n, FEE_A - 1n, FEE_A, FEE_A + 1n, 2n * FEE_A, 10n ** 17n];
    for (const allowance of allowances) {
      const h = harness({ mirror: { allowance } });
      const r = await runFeeEngine(h.deps, { now: NOW, network: "testnet" });
      const cap = allowance < FEE_A ? allowance : FEE_A;
      expect(r.pulled.map((p) => p.amount)).toEqual([cap]);
      for (const bytes of h.sent) {
        const debit = inspectFeeTransfer(bytes).transfers.find((t) => t.approved);
        expect(debit?.amount).toBe(-cap);
      }
      // The store refuses anything above the assessed fee even if asked directly.
      const id = "fee_assessed:0.0.10928850:2026-11";
      const tx = `${AGENT}-1800000000-000000000`;
      expect(
        await h.store.recordPull({ assessmentId: id, accountId: HOLDER, txId: tx, amount: FEE_A + 1n }, 30),
      ).not.toBe("recorded");
    }
  });

  it("does not pull without an allowance, within 30 days of the last pull, or with the kill switch off", async () => {
    const none = harness({ mirror: { allowance: null } });
    const r1 = await runFeeEngine(none.deps, { now: NOW, network: "testnet" });
    expect(r1.notPulled).toEqual([expect.objectContaining({ reason: "no-allowance" })]);

    const recent = harness();
    recent.store.collections.set("fee_assessed:0.0.10928850:2026-10", {
      assessmentId: "fee_assessed:0.0.10928850:2026-10",
      accountId: HOLDER,
      txId: `${AGENT}-${1796094000 - 20 * 86_400}-000000000`,
      amount: 1n,
      method: "allowance",
      result: "SUCCESS",
    });
    const r2 = await runFeeEngine(recent.deps, { now: NOW, network: "testnet" });
    expect(r2.notPulled).toEqual([expect.objectContaining({ reason: "pulled-within-window" })]);

    const off = harness();
    off.store.pullsOn = false;
    const r3 = await runFeeEngine(off.deps, { now: NOW, network: "testnet" });
    expect(r3.notPulled).toEqual([expect.objectContaining({ reason: "kill-switch" })]);
    expect(r3.killSwitch).toMatch(/fee_pulls are switched off: test/);
    expect(r3.assessed[0]?.stored).toBe("recorded"); // assessment still runs
    for (const h of [none, recent, off]) {
      expect(h.signs.n).toBe(0);
      expect(h.sent).toEqual([]);
    }
  });

  it("books a failed pull's fee and drops a pull that never reached consensus", async () => {
    const h = harness();
    await runFeeEngine(h.deps, { now: NOW, network: "testnet" });
    const txId = `${AGENT}-1796093995-000000000`;
    h.confirmations.set(txId, {
      state: "failed",
      result: "AMOUNT_EXCEEDS_ALLOWANCE",
      chargedFee: 98_765n,
      consensusTimestamp: "1796094001.000000001",
    });
    const r = await runFeeEngine(h.deps, { now: new Date(NOW.getTime() + 60_000), network: "testnet" });
    expect(r.failed).toEqual([
      { accountId: HOLDER, txId, result: "AMOUNT_EXCEEDS_ALLOWANCE", chargedFee: 98_765n },
    ]);
    expect(h.store.costs.get(`hedera_fee:${txId}`)).toEqual({ amount: 98_765n, pd: 20_788 });
    expect(r.notPulled).toEqual([expect.objectContaining({ reason: "already-collected" })]);

    const lost = harness();
    await runFeeEngine(lost.deps, { now: NOW, network: "testnet" });
    const early = await runFeeEngine(lost.deps, {
      now: new Date(NOW.getTime() + 60_000),
      network: "testnet",
    });
    expect(early.waiting).toEqual([txId]);
    const late = await runFeeEngine(lost.deps, {
      now: new Date(NOW.getTime() + 600_000),
      network: "testnet",
    });
    expect(late.dropped).toEqual([txId]);
    // Dropped, so the window is free again and the same run pulls anew.
    expect(late.pulled).toHaveLength(1);
  });

  it("sends Ledger holders an invoice instead of a pull, and records the payment it finds", async () => {
    const h = harness({ client: { walletKind: "ledger" } });
    const r = await runFeeEngine(h.deps, { now: NOW, network: "testnet" });
    const id = "fee_assessed:0.0.10928850:2026-11";
    expect(r.invoicesDue).toEqual([{ accountId: HOLDER, assessmentId: id, fee: FEE_A }]);
    expect(h.signs.n).toBe(0);
    const payTx = `${HOLDER}-1796200000-000000000`;
    const deps: FeeEngineDeps = {
      ...h.deps,
      collect: {
        ...(h.deps.collect as NonNullable<FeeEngineDeps["collect"]>),
        invoicePayment: async (expect, from) =>
          expect.memo === `restaker:fee:${id}` && from === periodStartSeconds(20_788)
            ? { txId: payTx, amount: FEE_A, consensusTimestamp: "1796200005.000000000" }
            : undefined,
      },
    };
    const r2 = await runFeeEngine(deps, { now: new Date("2026-12-03T03:00:00Z"), network: "testnet" });
    expect(r2.invoicesPaid).toEqual([{ accountId: HOLDER, assessmentId: id, txId: payTx, amount: FEE_A }]);
    expect(decodeLedgerMessage(h.store.outbox.get(`fee_collected:${payTx}`) ?? "")).toMatchObject({
      fee: FEE_A.toString(),
      asm: id,
    });
  });

  it("skips and flags a holder who left the target node, and a month whose archive is incomplete", async () => {
    const moved = harness({ mirror: { stakedNode: 21 } });
    const r = await runFeeEngine(moved.deps, { now: NOW, network: "testnet" });
    expect(r.skipped).toEqual([expect.objectContaining({ reason: "moved-away" })]);
    expect(r.problems).toHaveLength(1);

    const gap = harness();
    const r2 = await runFeeEngine(
      { ...gap.deps, snapshots: (p) => (p === 20_787 ? undefined : archiveSnapshotSource(archive)(p)) },
      { now: NOW, network: "testnet" },
    );
    expect(r2.skipped).toEqual([{ accountId: HOLDER, reason: "basis-missing", detail: "snapshots 20787" }]);
    expect(gap.store.assessments.size).toBe(0);
    expect(gap.store.outbox.size).toBe(0);
  });

  it("publishes a holder who opted into a hash under the salted name only", async () => {
    const h = harness({ client: { optHashInLedger: true } });
    const r = await runFeeEngine(h.deps, { now: NOW, network: "testnet", dryRun: true });
    const holder = await saltedHolderRef("fee-engine-test-salt")(HOLDER, true);
    expect(r.assessed[0]).toMatchObject({ holder, assessmentId: `fee_assessed:${holder}:2026-11` });
  });

  it("re-checks the fee floor on the published decision when a price is given", async () => {
    const h = harness();
    // At $0.0446 the projected 12-month fee on 789M HBAR is far above $5.
    const ok = await runFeeEngine(
      { ...h.deps, floor: { usdPerHbar: parseDec("0.0446") } },
      { now: NOW, network: "testnet", dryRun: true },
    );
    expect(ok.assessed).toHaveLength(1);
    const small = harness({ client: { move: { ...MOVE, stake: 10_000_000_000n } } }); // 100 HBAR
    const below = await runFeeEngine(
      { ...small.deps, floor: { usdPerHbar: parseDec("0.0446") } },
      { now: NOW, network: "testnet", dryRun: true },
    );
    expect(below.skipped).toEqual([{ accountId: HOLDER, reason: "below-floor", detail: "below-floor" }]);
  });

  it("dry run reads only: nothing stored, signed or sent", async () => {
    const h = harness();
    const r = await runFeeEngine(h.deps, { now: NOW, network: "testnet", dryRun: true });
    expect(r.assessed[0]).toMatchObject({ fee: FEE_A, stored: "dry-run" });
    expect(r.wouldPull).toEqual([
      {
        accountId: HOLDER,
        assessmentId: "fee_assessed:0.0.10928850:2026-11",
        amount: FEE_A,
        remainingAllowance: 1_000_000_000_000n,
        limitedBy: [],
      },
    ]);
    expect(h.store.assessments.size + h.store.outbox.size + h.store.collections.size).toBe(0);
    expect(h.signs.n).toBe(0);
  });
});

describe("runFeeEngine on mainnet: forced shadow mode", () => {
  it("assesses and publishes, reports the pre-check, and never signs or sends, even with collect deps", async () => {
    const h = harness();
    const r = await runFeeEngine(h.deps, { now: NOW, network: "mainnet" });
    expect(r).toMatchObject({ mode: "shadow", shadowNote: SHADOW_NOTE, dryRun: false });
    expect(r.assessed[0]).toMatchObject({ fee: FEE_A, stored: "recorded" });
    expect(decodeLedgerMessage(h.store.outbox.get("fee_assessed:0.0.10928850:2026-11") ?? "").t).toBe(
      "fee_assessed",
    );
    expect(r.wouldPull).toEqual([expect.objectContaining({ amount: FEE_A })]);
    expect(r.pulled).toEqual([]);
    expect(h.signs.n).toBe(0);
    expect(h.sent).toEqual([]);
    expect(h.store.collections.size).toBe(0);
  });

  it("does not settle pulls or invoices on mainnet", async () => {
    const h = harness();
    h.store.collections.set("x", {
      assessmentId: "x",
      accountId: HOLDER,
      txId: `${AGENT}-1796000000-000000000`,
      amount: 1n,
      method: "allowance",
      result: "PENDING",
    });
    const r = await runFeeEngine(h.deps, { now: NOW, network: "mainnet" });
    expect(r.confirmed).toEqual([]);
    expect(r.dropped).toEqual([]);
    expect(h.store.collections.get("x")?.result).toBe("PENDING");
  });

  it("needs the collect dependencies on testnet unless it is a dry run", async () => {
    const rest: FeeEngineDeps = { ...harness().deps };
    delete rest.collect;
    await expect(runFeeEngine(rest, { now: NOW, network: "testnet" })).rejects.toThrow(/collect/);
    await expect(runFeeEngine(rest, { now: NOW, network: "mainnet" })).resolves.toMatchObject({
      mode: "shadow",
    });
  });
});
