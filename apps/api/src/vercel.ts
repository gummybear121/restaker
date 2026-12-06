import type { IncomingMessage, ServerResponse } from "node:http";
import { createApi } from "./app.ts";
import { loadApiConfig } from "./config.ts";

/**
 * Vercel serverless entry (bundled by scripts/bundle-vercel.sh into one file). One Fastify instance per
 * warm function instance; requests are handed to its Node server. Sign-in challenges live in that
 * instance's memory (MemoryChallengeStore), which holds for one warm instance; a durable store is the
 * fix when traffic spreads over several.
 */
const ready = (async () => {
  const app = createApi(loadApiConfig());
  await app.ready();
  return app;
})();

export default async function handler(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const app = await ready;
  app.server.emit("request", req, res);
}
