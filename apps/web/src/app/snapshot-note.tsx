import type { SnapshotMeta } from "../lib/api.ts";

export function SnapshotNote({ snapshot }: { snapshot: SnapshotMeta }) {
  return (
    <p className="muted small snapshot-note">
      Mainnet staking period {snapshot.period} ({snapshot.date}), read from the public mirror node at{" "}
      {snapshot.fetchedAt.slice(11, 16)} UTC.
      {!snapshot.current && " Today's period is not published yet, so these are yesterday's numbers."} This is
      general information from public network data, the same for everyone. It is not investment advice.
    </p>
  );
}
