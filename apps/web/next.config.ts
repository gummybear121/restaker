import type { NextConfig } from "next";

// Where the Fastify API listens. Rewrites are resolved when `next build` runs, so set this at build time.
const apiOrigin = process.env["RESTAKER_API_ORIGIN"] ?? "http://127.0.0.1:3001";

const config: NextConfig = {
  reactStrictMode: true,
  // Workspace packages ship TypeScript source. @restaker/core is SDK-free; @restaker/hedera must never
  // be imported here (it carries SDK 2.90.1, build plan Section 3.7).
  transpilePackages: ["@restaker/core"],
  async rewrites() {
    return [{ source: "/api/:path*", destination: `${apiOrigin}/:path*` }];
  },
};

export default config;
