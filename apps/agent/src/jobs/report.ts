import type { RateSelfCheck, Snapshot, V10Observation, V10Verdict } from "@restaker/core";
import { buildSnapshot, checkPublishedRate, nodeRate, observeV10, settleV10 } from "@restaker/core";
import type { FileArchive } from "../archive/file-archive.ts";

export interface GoldenPair {
  period: number;
  nodesChecked: number;
  mismatches: { nodeId: number; predicted: string; published: string }[];
}

export interface ArchiveReport {
  periods: number[];
  gaps: number[];
  integrityProblems: { period: number; problems: string[] }[];
  rateChecks: RateSelfCheck[];
  golden: GoldenPair[];
  v10: V10Observation[];
  v10Verdict: V10Verdict;
}

export function loadArchivedSnapshot(archive: FileArchive, period: number): Snapshot {
  const m = archive.manifest(period);
  const read = (name: string) => archive.readFile(period, name);
  const pages = m.files
    .filter((f) => f.role === "snapshot" && f.file.startsWith("network-nodes-"))
    .map((f) => f.file)
    .sort((a, b) => Number(/\d+/.exec(a)?.[0]) - Number(/\d+/.exec(b)?.[0]));
  return buildSnapshot(read("network-stake.json"), pages.map(read));
}

/**
 * Phase 1 exit-criteria evidence from the archive: integrity and gaps (criterion 2), the published-R
 * self-check, the golden node-rate test on every consecutive pair (criterion 3), and V10.
 */
export function buildReport(archive: FileArchive): ArchiveReport {
  const periods = archive.periods();
  const snaps = new Map(periods.map((p) => [p, loadArchivedSnapshot(archive, p)]));
  const golden: GoldenPair[] = [];
  const v10: V10Observation[] = [];
  for (const p of periods) {
    const day = snaps.get(p);
    const next = snaps.get(p + 1);
    if (!day || !next) continue;
    const mismatches: GoldenPair["mismatches"] = [];
    let nodesChecked = 0;
    for (const n of day.nodes) {
      const pub = next.nodes.find((x) => x.nodeId === n.nodeId);
      if (!pub) continue;
      nodesChecked += 1;
      const predicted = nodeRate({
        networkRate: next.previousRate,
        stakeRewardStart: n.stakeRewarded,
        maxStake: n.maxStake,
      });
      if (predicted !== pub.rewardRateStart) {
        mismatches.push({
          nodeId: n.nodeId,
          predicted: predicted.toString(),
          published: pub.rewardRateStart.toString(),
        });
      }
    }
    golden.push({ period: p, nodesChecked, mismatches });
    v10.push(observeV10(day, next));
  }
  return {
    periods,
    gaps: archive.gaps(),
    integrityProblems: periods
      .map((p) => ({ period: p, problems: archive.verify(p) }))
      .filter((x) => x.problems.length > 0),
    rateChecks: periods.map((p) => checkPublishedRate(snaps.get(p) as Snapshot)),
    golden,
    v10,
    v10Verdict: settleV10(v10),
  };
}

export function formatReport(r: ArchiveReport): string {
  const lines = [
    `Archive: ${r.periods.length} period(s) ${r.periods[0] ?? "-"}…${r.periods.at(-1) ?? "-"}, gaps: ${r.gaps.length ? r.gaps.join(", ") : "none"}`,
    `Integrity: ${r.integrityProblems.length ? JSON.stringify(r.integrityProblems) : "all hashes verified"}`,
    "Published R self-check (rate of the period before each snapshot):",
    ...r.rateChecks.map(
      (c) =>
        `  period ${c.period}: published ${c.published}, computed ${c.computedMin}–${c.computedMax} → ${c.ok ? "OK" : "MISMATCH"}${c.exact ? "" : " (advisory: reserve below threshold)"}`,
    ),
    "Golden node rates (rate(D+1) = nodeRate(R, stake_rewarded(D))):",
    ...(r.golden.length
      ? r.golden.map(
          (g) =>
            `  period ${g.period}: ${g.nodesChecked} nodes, ${g.mismatches.length} mismatch(es)${g.mismatches.length ? ` ${JSON.stringify(g.mismatches)}` : ""}`,
        )
      : ["  needs two consecutive archived periods"]),
    "V10 (does removed-node stake count in T?):",
    ...(r.v10.length
      ? r.v10.map(
          (o) =>
            `  period ${o.period}: T ${o.rewardedStakeHbar}, Σ live ${o.liveRewardedStakeHbar}, hidden ${o.hiddenStakeHbar} → ${o.verdict}`,
        )
      : ["  needs two consecutive archived periods"]),
    `  settled: ${r.v10Verdict}${r.v10Verdict === "unclear" ? " (needs 3 agreeing days)" : ""}`,
  ];
  return lines.join("\n");
}
