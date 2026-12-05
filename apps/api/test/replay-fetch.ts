import { readFileSync } from "node:fs";
import { join } from "node:path";
import { TESTNET_NODES_DIR } from "./fixture-paths.ts";

interface Manifest {
  files: { file: string; url: string }[];
}

/**
 * A fetch that serves the real responses recorded in `dir`'s manifest by path+query, and 404 for anything
 * else. `failWith` answers every request with that status instead (no invented bodies either way).
 */
export function replayRecorded(
  dir: string,
  opts: { failWith?: number } = {},
): { fetch: typeof fetch; log: string[] } {
  const manifest = JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8")) as Manifest;
  const routes = new Map<string, string>();
  for (const f of manifest.files) {
    const u = new URL(f.url);
    routes.set(`${u.pathname}${u.search}`, readFileSync(join(dir, f.file), "utf8"));
  }
  const log: string[] = [];
  const replay: typeof fetch = async (input) => {
    const u = new URL(String(input));
    const path = `${u.pathname}${u.search}`;
    log.push(path);
    const body = opts.failWith === undefined ? routes.get(path) : undefined;
    if (body === undefined) {
      const status = opts.failWith ?? 404;
      return new Response(`{"_status":{"messages":[{"message":"replay ${status}"}]}}`, { status });
    }
    return new Response(body, { status: 200, headers: { "content-type": "application/json" } });
  };
  return { fetch: replay, log };
}

/** The recorded real testnet /network/nodes pages. */
export function replayTestnetNodes(opts: { failWith?: number } = {}): { fetch: typeof fetch; log: string[] } {
  return replayRecorded(TESTNET_NODES_DIR, opts);
}
