import { readFileSync } from "node:fs";
import { join } from "node:path";

/** Serves the real responses recorded in `dir`/manifest.json by path+query; 404 for anything else. */
export function replayRecorded(dir: string): { fetch: typeof fetch; log: string[] } {
  const manifest = JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8")) as {
    files: { file: string; url: string }[];
  };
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
    const body = routes.get(path);
    if (body === undefined)
      return new Response(`{"_status":{"messages":[{"message":"not recorded"}]}}`, { status: 404 });
    return new Response(body, { status: 200, headers: { "content-type": "application/json" } });
  };
  return { fetch: replay, log };
}
