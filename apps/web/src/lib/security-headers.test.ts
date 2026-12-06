import { describe, expect, it } from "vitest";
import config, { contentSecurityPolicy } from "../../next.config.ts";

/** Build plan Phase 3 security checks: a Content Security Policy and the standard hardening headers. */
const directives = new Map(
  contentSecurityPolicy.split("; ").map((d) => {
    const [name = "", ...sources] = d.split(" ");
    return [name, sources] as const;
  }),
);

describe("security headers (next.config.ts)", () => {
  it("are sent on every path", async () => {
    const rules = (await config.headers?.()) ?? [];
    expect(rules).toHaveLength(1);
    expect(rules[0]?.source).toBe("/:path*");
    const keys = rules[0]?.headers.map((h) => h.key.toLowerCase());
    expect(keys).toEqual([
      "content-security-policy",
      "x-frame-options",
      "referrer-policy",
      "x-content-type-options",
      "permissions-policy",
    ]);
  });

  it("forbid framing, plugins, foreign forms and base-URL changes", () => {
    expect(directives.get("frame-ancestors")).toEqual(["'none'"]);
    expect(directives.get("object-src")).toEqual(["'none'"]);
    expect(directives.get("form-action")).toEqual(["'self'"]);
    expect(directives.get("base-uri")).toEqual(["'self'"]);
    expect(directives.get("default-src")).toEqual(["'self'"]);
  });

  it("load scripts only from this site, with no eval outside development", () => {
    expect(directives.get("script-src")).toEqual(["'self'", "'unsafe-inline'"]);
  });

  it("let /ledger read the public mirror nodes and /move reach WalletConnect", () => {
    const connect = directives.get("connect-src") ?? [];
    for (const origin of [
      "'self'",
      "https://mainnet-public.mirrornode.hedera.com",
      "https://testnet.mirrornode.hedera.com",
      "wss://relay.walletconnect.org",
      "https://rpc.walletconnect.org",
      "https://api.web3modal.org",
    ])
      expect(connect).toContain(origin);
    expect(connect.some((o) => o === "*" || o === "https:" || o === "wss:")).toBe(false);
    expect(directives.get("frame-src")).toContain("https://verify.walletconnect.org");
  });
});
