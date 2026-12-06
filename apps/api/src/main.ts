import { parseMirrorJson } from "@restaker/core";
import { fetchAccount, Mirror } from "@restaker/hedera";
import { loadApiConfig } from "./config.ts";
import { buildServer } from "./server.ts";

const config = loadApiConfig();
const mirror = new Mirror(config.mirrorSources);
const app = buildServer({
  network: config.network,
  mirror,
  checkMirror: new Mirror(config.checkMirrorSources),
  ...(config.auth
    ? {
        auth: {
          ...config.auth,
          // The raw record, `key` included (the core AccountSchema strips it).
          loadAccount: async (id: string) => parseMirrorJson((await fetchAccount(mirror, id)).file.text),
        },
      }
    : {}),
  hardening: { rateLimit: { limits: config.hardening.rateLimits, mirror: config.hardening.mirror } },
  limits: {
    trustProxy: config.hardening.trustProxy,
    ...(config.hardening.requestTimeoutMs === undefined
      ? {}
      : { requestTimeoutMs: config.hardening.requestTimeoutMs }),
    ...(config.hardening.handlerTimeoutMs === undefined
      ? {}
      : { handlerTimeoutMs: config.hardening.handlerTimeoutMs }),
  },
  checkCacheTtlMs: config.hardening.checkCacheTtlMs,
  logger: { level: config.logLevel },
});
await app.listen({ host: config.host, port: config.port });
