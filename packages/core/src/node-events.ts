import { z } from "zod";
import { parseMirrorJson, stringifyMirrorJson } from "./mirror/json.ts";
import type { Period } from "./units.ts";

/**
 * Node-event watcher, archive half (build plan Phase 2 task I, Section 3.3 step 2).
 *
 * The mirror's /transactions list does not say which node a NODEUPDATE touched (entity_id is null;
 * checked on mainnet 2026-12-05), so node changes are found by diffing the raw /network/nodes entries
 * of consecutive archived snapshots. Stake and rate fields change every day and are ignored; so is
 * `timestamp`, which the mirror stamps on the whole address book at once.
 */
export const NODE_IDENTITY_FIELDS = [
  "node_account_id",
  "admin_key",
  "public_key",
  "node_cert_hash",
  "service_endpoints",
  "grpc_proxy_endpoint",
  "description",
  "memo",
  "decline_reward",
  "file_id",
  "associated_registered_nodes",
] as const;

export type NodeEventKind = "created" | "deleted" | "updated";

export interface NodeEvent {
  nodeId: number;
  /** The snapshot in which the change is first visible. */
  period: Period;
  kind: NodeEventKind;
  /** For "updated": the identity fields that differ. */
  fields: string[];
}

const RawNodesPage = z.object({ nodes: z.array(z.looseObject({ node_id: z.bigint() })) });

/** node_id → raw entry, from every /network/nodes page of one snapshot (lossless parse). */
export function rawNodeEntries(pageTexts: readonly string[]): Map<number, Record<string, unknown>> {
  const out = new Map<number, Record<string, unknown>>();
  for (const text of pageTexts) {
    for (const n of RawNodesPage.parse(parseMirrorJson(text)).nodes) out.set(Number(n.node_id), n);
  }
  return out;
}

const canonical = (v: unknown): string => stringifyMirrorJson(v ?? null);

/** Events between two consecutive snapshots, ascending node_id. */
export function diffNodeEntries(
  before: ReadonlyMap<number, Record<string, unknown>>,
  after: ReadonlyMap<number, Record<string, unknown>>,
  period: Period,
): NodeEvent[] {
  const ids = [...new Set([...before.keys(), ...after.keys()])].sort((a, b) => a - b);
  const events: NodeEvent[] = [];
  for (const nodeId of ids) {
    const b = before.get(nodeId);
    const a = after.get(nodeId);
    if (!b && a) events.push({ nodeId, period, kind: "created", fields: [] });
    else if (b && !a) events.push({ nodeId, period, kind: "deleted", fields: [] });
    else if (a && b) {
      const fields = NODE_IDENTITY_FIELDS.filter((f) => canonical(a[f]) !== canonical(b[f]));
      if (fields.length > 0) events.push({ nodeId, period, kind: "updated", fields });
    }
  }
  return events;
}

/** Events over an archive: `snapshots` are (period, node page texts); only consecutive periods are diffed. */
export function nodeEventsFromArchive(
  snapshots: readonly { period: Period; nodePages: readonly string[] }[],
): NodeEvent[] {
  const sorted = [...snapshots].sort((a, b) => a.period - b.period);
  const events: NodeEvent[] = [];
  for (let i = 1; i < sorted.length; i++) {
    const prev = sorted[i - 1];
    const cur = sorted[i];
    if (!prev || !cur || cur.period !== prev.period + 1) continue;
    events.push(
      ...diffNodeEntries(rawNodeEntries(prev.nodePages), rawNodeEntries(cur.nodePages), cur.period),
    );
  }
  return events;
}

/**
 * Allocator exclusions: a node updated or created within `windowPeriods` of `latest` is not a target
 * (Section 3.3: "touched by NODEUPDATE or NODEDELETE in the last 14 days ... created less than 14 days
 * ago"). Deleted nodes are absent from the snapshot and so never targets anyway.
 */
export function nodeEventExclusions(
  events: readonly NodeEvent[],
  latest: Period,
  windowPeriods = 14,
): Map<number, string> {
  const out = new Map<number, string>();
  for (const e of [...events].sort((a, b) => b.period - a.period)) {
    if (e.kind === "deleted" || latest - e.period >= windowPeriods || out.has(e.nodeId)) continue;
    out.set(
      e.nodeId,
      e.kind === "created"
        ? `created in period ${e.period}`
        : `updated (${e.fields.join(", ")}) in period ${e.period}`,
    );
  }
  return out;
}
