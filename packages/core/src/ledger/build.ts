import { formatDec } from "../decimal.ts";
import { balanceRatio } from "../network-rate.ts";
import type { Snapshot } from "../snapshot.ts";
import { TINYBARS_PER_HBAR } from "../units.ts";
import type { LedgerMessage } from "./messages.ts";

/**
 * The daily `snapshot` ledger message (Section 4.3): anchors the archive digest on HCS with the
 * values a reader needs to check it. R and T are of the period before `pd` (see ADR-0011); T is in
 * tinybar, whole-HBAR precise. The id `snapshot:<pd>` makes it idempotent in the outbox.
 */
export function snapshotLedgerMessage(
  snapshot: Snapshot,
  digest: string,
  source: string,
  at: Date,
): Extract<LedgerMessage, { t: "snapshot" }> {
  const T = (snapshot.previousRewardedStakeHbar ?? 0n) * TINYBARS_PER_HBAR;
  return {
    p: "restaker",
    v: 1,
    t: "snapshot",
    id: `snapshot:${snapshot.period}`,
    pd: snapshot.period,
    ts: at.toISOString(),
    R: snapshot.previousRate.toString(),
    T: T.toString(),
    b: formatDec(balanceRatio(snapshot.unreservedBalance)),
    nodes: snapshot.nodes.length,
    sha: digest,
    src: source,
  };
}
