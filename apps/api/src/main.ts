import { createApi } from "./app.ts";
import { loadApiConfig } from "./config.ts";

const config = loadApiConfig();
const app = createApi(config);
await app.listen({ host: config.host, port: config.port });
