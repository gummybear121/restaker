import { readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";

/**
 * Serves archived real mainnet responses at the paths they were fetched from, so transport
 * tests run on real chain data. Faults (status codes, delays) are injected per path; the
 * bodies themselves are never invented.
 */
export interface Fault {
  status: number;
  headers?: Record<string, string>;
}

export interface ReplayServer {
  baseUrl: string;
  /** Requests received, in order (path + query). */
  log: string[];
  /** Queue faults for a path; each request consumes one before real data is served. */
  fail(path: string, ...faults: Fault[]): void;
  close(): Promise<void>;
}

const FIXTURES = join(import.meta.dirname, "..", "..", "core", "test", "fixtures", "mainnet");

interface Manifest {
  files: { file: string; url: string }[];
}

/** Routes for one archived period: path+query → body. */
export function periodRoutes(period: number): Map<string, string> {
  const dir = join(FIXTURES, `pd-${period}`);
  const manifest = JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8")) as Manifest;
  const routes = new Map<string, string>();
  for (const f of manifest.files) {
    const u = new URL(f.url);
    routes.set(`${u.pathname}${u.search}`, readFileSync(join(dir, f.file), "utf8"));
  }
  return routes;
}

export async function startReplayServer(routes: Map<string, string>): Promise<ReplayServer> {
  const faults = new Map<string, Fault[]>();
  const log: string[] = [];
  const server: Server = createServer((req, res) => {
    const path = req.url ?? "/";
    log.push(path);
    const queued = faults.get(path);
    const fault = queued?.shift();
    if (fault) {
      res.writeHead(fault.status, { "content-type": "application/json", ...fault.headers });
      res.end(JSON.stringify({ _status: { messages: [{ message: `injected ${fault.status}` }] } }));
      return;
    }
    const body = routes.get(path);
    if (body === undefined) {
      res.writeHead(404, { "content-type": "application/json" });
      res.end('{"_status":{"messages":[{"message":"Not found"}]}}');
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(body);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    log,
    fail(path, ...f) {
      faults.set(path, [...(faults.get(path) ?? []), ...f]);
    },
    close: () => new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve()))),
  };
}
