import type { NextConfig } from "next";

// Where the Fastify API listens. Rewrites are resolved when `next build` runs, so set this at build time.
const apiOrigin = process.env["RESTAKER_API_ORIGIN"] ?? "http://127.0.0.1:3001";

const isDev = process.env.NODE_ENV === "development";

/**
 * Content Security Policy, nonce-free (Next 16 guide "Without Nonces"), so pages can stay static and cacheable.
 * Every remote origin is listed with the reason it is there. The browser talks to:
 *  - this site ('self'): pages, /_next assets, and the API through the /api rewrite;
 *  - the public Hedera mirror nodes: /ledger reads the HCS topic from the mainnet mirror in the browser,
 *    and the testnet mirror is the move page's network today;
 *  - Hedera gRPC-web proxies: the Hedera AppKit adapter (hedera-wallet-connect 2.1.3, getBalance) shows the
 *    connected account's balance with SDK 2.79.0's web client, which calls the nodes' gRPC-web endpoints
 *    (mainnet *.swirldslabs.com and node01-00-grpc.swirlds.com, testnet *-grpc.hedera.com). Only the
 *    balance in the wallet modal depends on these;
 *  - WalletConnect / Reown, only on /move (lib/wallet.ts, AppKit 1.8.24, @walletconnect/core 2.23 and 2.26):
 *      wss://relay.walletconnect.org   the WalletConnect relay: pairing, session and sign requests;
 *      https://rpc.walletconnect.org   Reown's blockchain API (identity, balances) used by AppKit;
 *      https://api.web3modal.org       project config, the wallet list and wallet images;
 *      https://pulse.walletconnect.org AppKit's event telemetry (fails quietly if blocked);
 *      https://verify.walletconnect.org and .com  the Verify API: an iframe plus fetches that attest
 *                                      this site's domain to the wallet;
 *      https://echo.walletconnect.com  push registration in @walletconnect/core;
 *      https://secure.walletconnect.org  AppKit's embedded-wallet frame (email/social sign-in);
 *      https://fonts.reown.com         the AppKit modal's fonts (@font-face in its web components).
 *
 * 'unsafe-inline' is required, and why:
 *  - script-src: the App Router streams the RSC payload as inline <script>self.__next_f.push(...)</script>
 *    tags and boots hydration with inline scripts. Without a per-request nonce (proxy.ts plus dynamic
 *    rendering of every page) there is no way to allow those but 'unsafe-inline'. Inline scripts are
 *    only what Next emits; the app itself has none.
 *  - style-src: React server-renders `style={...}` props as style attributes (onboarding steps), and
 *    AppKit's Lit components set inline styles and inject <style> elements into their shadow roots.
 * 'unsafe-eval' is added in development only: React uses eval there to rebuild server error stacks.
 *
 * img-src allows any https image: wallets supply their own icon URLs in WalletConnect session metadata,
 * and AppKit turns fetched wallet images into blob: URLs. Images cannot run code.
 * frame-ancestors 'none' (and X-Frame-Options DENY for old browsers): no site may frame Restaker,
 * so the move page cannot be clickjacked.
 */
const csp: Record<string, string[]> = {
  "default-src": ["'self'"],
  "script-src": ["'self'", "'unsafe-inline'", ...(isDev ? ["'unsafe-eval'"] : [])],
  "style-src": ["'self'", "'unsafe-inline'"],
  "img-src": ["'self'", "data:", "blob:", "https:"],
  "font-src": ["'self'", "https://fonts.reown.com"],
  "connect-src": [
    "'self'",
    "https://mainnet-public.mirrornode.hedera.com",
    "https://testnet.mirrornode.hedera.com",
    "https://*.swirldslabs.com",
    "https://node01-00-grpc.swirlds.com",
    "https://*.hedera.com",
    "wss://relay.walletconnect.org",
    "https://rpc.walletconnect.org",
    "https://api.web3modal.org",
    "https://pulse.walletconnect.org",
    "https://verify.walletconnect.org",
    "https://verify.walletconnect.com",
    "https://echo.walletconnect.com",
  ],
  "frame-src": [
    "https://verify.walletconnect.org",
    "https://verify.walletconnect.com",
    "https://secure.walletconnect.org",
  ],
  "object-src": ["'none'"],
  "base-uri": ["'self'"],
  "form-action": ["'self'"],
  "frame-ancestors": ["'none'"],
};

export const contentSecurityPolicy = Object.entries(csp)
  .map(([directive, sources]) => `${directive} ${sources.join(" ")}`)
  .join("; ");

export const securityHeaders: { key: string; value: string }[] = [
  { key: "Content-Security-Policy", value: contentSecurityPolicy },
  { key: "X-Frame-Options", value: "DENY" },
  // Outbound links (HashScan, the mirror) get the origin only, never the path with an account ID in it.
  { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
  { key: "X-Content-Type-Options", value: "nosniff" },
  // Nothing on the site needs these. Wallets that use USB or HID (Ledger) do so in their own app.
  {
    key: "Permissions-Policy",
    value:
      "camera=(), microphone=(), geolocation=(), payment=(), usb=(), hid=(), serial=(), browsing-topics=()",
  },
];

const config: NextConfig = {
  reactStrictMode: true,
  poweredByHeader: false,
  // Workspace packages ship TypeScript source. @restaker/core is SDK-free; @restaker/hedera must never
  // be imported here (it carries SDK 2.90.1, build plan Section 3.7).
  transpilePackages: ["@restaker/core"],
  async rewrites() {
    return [{ source: "/api/:path*", destination: `${apiOrigin}/:path*` }];
  },
  async headers() {
    return [{ source: "/:path*", headers: securityHeaders }];
  },
};

export default config;
