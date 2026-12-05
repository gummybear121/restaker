import type { NetworkNode } from "@restaker/core";
import { NetworkNodesPageSchema, parseMirrorJson } from "@restaker/core";
import type { Mirror } from "./mirror/failover.ts";
import { NODES_FIRST_PATH } from "./snapshot.ts";

/** Every node in the mirror's current node list (all pages, one source). */
export async function fetchNetworkNodes(mirror: Mirror): Promise<NetworkNode[]> {
  const pages = await mirror.getAllPages(NODES_FIRST_PATH);
  const nodes = pages.flatMap((p) => NetworkNodesPageSchema.parse(parseMirrorJson(p.text)).nodes);
  const ids = new Set(nodes.map((n) => n.node_id));
  if (ids.size !== nodes.length) throw new Error("mirror node list repeats a node_id");
  return nodes;
}
