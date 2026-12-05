import { Mirror } from "@restaker/hedera";
import { loadApiConfig } from "./config.ts";
import { buildServer } from "./server.ts";

const config = loadApiConfig();
const app = buildServer({
  network: config.network,
  mirror: new Mirror(config.mirrorSources),
  checkMirror: new Mirror(config.checkMirrorSources),
  logger: { level: config.logLevel },
});
await app.listen({ host: config.host, port: config.port });
