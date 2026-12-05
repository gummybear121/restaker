import type { CheckResult } from "@restaker/core";
import { checkAccount, formatHbar, periodDate, periodOf } from "@restaker/core";
import type { Mirror } from "@restaker/hedera";
import { fetchAccount, fetchSnapshot } from "@restaker/hedera";

/** Live check of one account against today's snapshot. */
export async function runCheck(mirror: Mirror, accountId: string, now = new Date()): Promise<CheckResult> {
  const period = periodOf(now.getTime() / 1000);
  const [{ snapshot }, { account }] = await Promise.all([
    fetchSnapshot(mirror, { expectedPeriod: period }),
    fetchAccount(mirror, accountId),
  ]);
  return checkAccount(account, snapshot);
}

const SEGMENT_TEXT: Record<CheckResult["segment"], string> = {
  removed: "staked to a node that no longer exists: earning 0%",
  "over-cap": "staked to a node over its 450M cap: diluted rate",
  stale: "rewards unpaid for more than 300 days: at risk of the 365-day forfeit",
  watch: "node is close to its cap",
  declined: "staking rewards are declined on this account",
  "not-node-staked": "not staked to a node",
  fine: "earning the full rate",
};

const hbar = (t: bigint) => `${formatHbar(t)} HBAR`;
const aprBps = (rate: bigint) => (rate * 365n * 10_000n) / 100_000_000n;
const pct = (bps: bigint) => `${bps / 100n}.${(bps % 100n).toString().padStart(2, "0")}%`;

export function formatCheck(r: CheckResult): string {
  const lines = [
    `Account ${r.accountId} on ${periodDate(r.period)} (period ${r.period})`,
    `  Status:        ${r.segment}: ${SEGMENT_TEXT[r.segment]}`,
    `  Staked to:     ${r.stakedNodeId === null ? "-" : `node_id ${r.stakedNodeId}${r.nodeAccountId ? ` (account ${r.nodeAccountId})` : " (removed)"}`}`,
    `  Stake:         ${r.stakeHbar} HBAR (whole HBAR count)`,
    `  Rate now:      ${r.currentRate} tinybar/HBAR/day (${pct(aprBps(r.currentRate))} APR) vs full ${r.networkRate} (${pct(aprBps(r.networkRate))})`,
    `  Loss:          ${hbar(r.lossPerDay)} a day, ${hbar(r.lossPerYear)} a year`,
  ];
  if (r.pendingRewardPhantom)
    lines.push("  Note:          the mirror's pending_reward on a removed node is never paid");
  if (r.unpaidDays !== undefined) lines.push(`  Unpaid days:   ${r.unpaidDays}`);
  lines.push(
    `  Move rule:     ${r.verdict}`,
    `  Switch cost:   ${hbar(r.switchCost)} (the move day earns nothing)${r.breakevenDays !== undefined ? `, break-even ${r.breakevenDays} day(s)` : ""}`,
  );
  if (r.verdict === "move") {
    if (r.targets.length === 0)
      lines.push(
        "  Targets:       none can take the whole stake under the buffer; splitting into several accounts is needed",
      );
    else {
      lines.push(
        "  Nodes with room (least full first; wf-v1 age and volatility filters need 14 days of archive):",
      );
      for (const t of r.targets.slice(0, 5)) {
        lines.push(
          `    node_id ${t.nodeId} (account ${t.accountId}) fill ${pct(t.fillBps)}, room ${hbar(t.room)}${t.description ? `  ${t.description}` : ""}`,
        );
      }
    }
  }
  lines.push("  This is general information from public network data, not investment advice.");
  return lines.join("\n");
}
