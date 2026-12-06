import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ArchivedFile } from "@restaker/hedera";
import { sha256Hex, snapshotDigest } from "@restaker/hedera";
import { FileArchive } from "../archive/file-archive.ts";
import { M1_ACCOUNT_FILE } from "./reserve.ts";
import { runReserveMonitor, STAKE_FILE } from "./reserve-monitor.ts";

const FIXTURES = join(import.meta.dirname, "../../../../packages/core/test/fixtures/mainnet/pd-20792");
const STAKE_20792 = readFileSync(join(FIXTURES, "network-stake.json"), "utf8");
const ACCOUNT_800 = readFileSync(join(FIXTURES, "account-0.0.800.json"), "utf8");
/** Period 20793's /network/stake as archived locally (pd-20793, sha256 f237b417...). */
const STAKE_20793 =
  '{"max_stake_rewarded":650000000000000000,"max_staking_reward_rate_per_hbar":4971,"max_total_reward":44518118978709,"node_reward_fee_fraction":0.1,"reserved_staking_rewards":2141739454771840,"reward_balance_threshold":8500000000000000,"stake_total":1350098112000000000,"staking_period":{"from":"1796515200.000000000","to":"1796601600.000000000"},"staking_period_duration":1440,"staking_periods_stored":365,"staking_reward_fee_fraction":0.1,"staking_reward_rate":44518118978709,"staking_start_threshold":25000000000000000,"unreserved_staking_reward_balance":9751336277326320}';

/** The 0.0.800 account fixture with the 00:30 balances recorded in docs/verification/M1.md. */
function m1Account(balance: bigint, timestamp: string): string {
  return ACCOUNT_800.replace('"balance":11897838961357329', `"balance":${balance}`).replace(
    '"timestamp":"1796479714.156325882"',
    `"timestamp":"${timestamp}"`,
  );
}

function file(name: string, text: string): ArchivedFile {
  return {
    name,
    url: `https://mirror.test/${name}`,
    source: "test",
    fetchedAt: "2026-12-06T00:30:00.000Z",
    sha256: sha256Hex(text),
    text,
  };
}

function archivePeriod(archive: FileArchive, period: number, stakeText: string, m1?: string): void {
  const files = [file(STAKE_FILE, stakeText)];
  archive.writeSnapshot(period, snapshotDigest(files), files);
  if (m1 !== undefined) archive.attach(period, file(M1_ACCOUNT_FILE, m1));
}

const at = (iso: string) => ({ now: new Date(iso) });

let dir: string;
let archive: FileArchive;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "restaker-reserve-monitor-"));
  archive = new FileArchive(dir);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("runReserveMonitor on real mainnet readings (20792, 20793)", () => {
  beforeEach(() => {
    archivePeriod(archive, 20792, STAKE_20792, m1Account(11_909_772_960_523_125n, "1796429911.000000000"));
    archivePeriod(archive, 20793, STAKE_20793, m1Account(11_888_398_621_547_963n, "1796516417.000000000"));
  });

  it("reports b = 1, the measured drains and the base and stress dates", () => {
    const r = runReserveMonitor(archive, at("2026-12-06T00:30:00Z"));
    expect(r).toMatchObject({
      today: 20793,
      latestPeriod: 20793,
      stale: false,
      unreserved: 9_751_336_277_326_320n,
      reserved: 2_141_739_454_771_840n,
      balance: 11_888_398_621_547_963n,
      b: "1",
      factor: "1",
      publishedRate: 4971n,
      drainPerDay: 39_822_070_888_786n, // 398,220.71 HBAR/day of unreserved
      balanceDrainPerDay: 21_374_338_975_162n, // the M1.md Δ: 213,743.39 HBAR
      alert: false,
      reasons: [],
      problems: [],
    });
    expect(r.projections.base).toMatchObject({
      source: "measured",
      crossingDate: "2027-01-06",
      daysToThreshold: 31,
    });
    expect(r.projections.stress).toMatchObject({
      source: "max-payout",
      drainPerDay: 44_518_118_978_709n,
      crossingDate: "2027-01-03",
      daysToThreshold: 28,
    });
    expect(r.rates.base).toHaveLength(91);
    expect(r.rates.base[0]?.rate).toBe(4971n); // the projection reproduces the published R
    expect(r.readings.map((x) => x.stakeFile)).toEqual([STAKE_FILE, STAKE_FILE]);
  });

  it("alerts when a projected crossing is within the window", () => {
    const r = runReserveMonitor(archive, { ...at("2026-12-06T00:30:00Z"), alertWithinDays: 30 });
    expect(r.alert).toBe(true);
    expect(r.reasons).toHaveLength(1);
    expect(r.reasons[0]).toMatch(/^stress: .* on 2027-01-03 \(28 days;/);
  });

  it("counts days from today and flags a stale reading", () => {
    const r = runReserveMonitor(archive, { ...at("2026-12-08T12:00:00Z"), horizonDays: 0 });
    expect(r).toMatchObject({ today: 20795, latestPeriod: 20793, stale: true });
    expect(r.projections.stress.daysToThreshold).toBe(26);
    expect(r.rates.stress).toHaveLength(1);
  });
});

describe("runReserveMonitor edge cases", () => {
  it("falls back to the plan's figures with one reading and no M1 balance", () => {
    archivePeriod(archive, 20792, STAKE_20792);
    const r = runReserveMonitor(archive, at("2026-12-05T14:00:00Z"));
    expect(r).toMatchObject({ balance: null, drainPerDay: null, balanceDrainPerDay: null, alert: false });
    expect(r.projections.base).toMatchObject({
      source: "plan",
      crossingDate: "2027-01-23",
      daysToThreshold: 49,
    });
    expect(r.projections.stress).toMatchObject({
      source: "max-payout",
      crossingDate: "2027-01-03",
      daysToThreshold: 29,
    });
  });

  it("alerts once unreserved is below 85M", () => {
    const below = STAKE_20792.replace(
      '"unreserved_staking_reward_balance":9791158348215106',
      '"unreserved_staking_reward_balance":7500000000000000',
    );
    archivePeriod(archive, 20792, below);
    const r = runReserveMonitor(archive, at("2026-12-05T14:00:00Z"));
    expect(r.alert).toBe(true);
    expect(r.b).toBe("0.88235294");
    expect(r.projections.base.status).toBe("below");
    expect(r.reasons).toEqual([
      "0.0.800 unreserved 75000000.00000000 HBAR is below 85000000.00000000: b = 0.88235294, R × 0.9861591692733564",
    ]);
  });

  it("skips a period whose /network/stake is for another period, and refuses an empty archive", () => {
    expect(() => runReserveMonitor(archive)).toThrow(/no archived 0.0.800 readings/);
    archivePeriod(archive, 20792, STAKE_20792);
    archivePeriod(archive, 20794, STAKE_20793);
    const r = runReserveMonitor(archive, at("2026-12-07T01:00:00Z"));
    expect(r.problems).toEqual(["pd-20794: network-stake.json is for period 20793"]);
    expect(r.latestPeriod).toBe(20792);
  });
});
