import { describe, expect, it } from "vitest";
import { issueSessionToken, SESSION_TTL_MS, sessionSecretFromEnv, verifySessionToken } from "./session.ts";

const SECRET = Buffer.from("test-session-secret-0123456789abcdef", "utf8");
const T0 = new Date("2026-12-06T12:00:00.000Z");

describe("session tokens", () => {
  it("issues a 12-hour token that verifies back to the same claims", () => {
    const { token, claims } = issueSessionToken("0.0.10223690", { secret: SECRET, now: T0 });
    expect(claims).toEqual({
      accountId: "0.0.10223690",
      issuedAt: T0,
      expiresAt: new Date("2026-12-07T00:00:00.000Z"),
    });
    expect(token).toMatch(/^v1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{43}$/);
    expect(verifySessionToken(token, { secret: SECRET, now: new Date(T0.getTime() + 1000) })).toEqual({
      ok: true,
      claims,
    });
  });

  it("expires after 12 hours", () => {
    const { token } = issueSessionToken("0.0.10223690", { secret: SECRET, now: T0 });
    const at = (ms: number) =>
      verifySessionToken(token, { secret: SECRET, now: new Date(T0.getTime() + ms) });
    expect(at(SESSION_TTL_MS - 1).ok).toBe(true);
    expect(at(SESSION_TTL_MS)).toEqual({ ok: false, reason: "token_expired" });
  });

  it("refuses a token signed with another secret", () => {
    const { token } = issueSessionToken("0.0.10223690", { secret: SECRET, now: T0 });
    const other = Buffer.from("another-secret-of-enough-length-000000", "utf8");
    expect(verifySessionToken(token, { secret: other, now: T0 })).toEqual({
      ok: false,
      reason: "bad_token_signature",
    });
  });

  it("refuses a token whose payload was changed to another account", () => {
    const { token } = issueSessionToken("0.0.10223690", { secret: SECRET, now: T0 });
    const [v, , sig] = token.split(".");
    const forged = Buffer.from(
      JSON.stringify({ acc: "0.0.2", iat: T0.getTime(), exp: T0.getTime() + SESSION_TTL_MS }),
    ).toString("base64url");
    expect(verifySessionToken(`${v}.${forged}.${sig}`, { secret: SECRET, now: T0 })).toEqual({
      ok: false,
      reason: "bad_token_signature",
    });
  });

  it("refuses malformed tokens", () => {
    const { token } = issueSessionToken("0.0.10223690", { secret: SECRET, now: T0 });
    for (const bad of [
      "",
      "v1",
      "v1.a",
      `v2${token.slice(2)}`,
      `${token}.x`,
      token.replace(/.$/, "!"),
      "x".repeat(600),
    ]) {
      expect(verifySessionToken(bad, { secret: SECRET, now: T0 })).toEqual({
        ok: false,
        reason: "malformed_token",
      });
    }
    const [v, payload] = token.split(".");
    expect(verifySessionToken(`${v}.${payload}.AAAA`, { secret: SECRET, now: T0 })).toEqual({
      ok: false,
      reason: "bad_token_signature",
    });
  });

  it("refuses short secrets and invalid account IDs", () => {
    expect(() => issueSessionToken("0.0.1", { secret: Buffer.from("short"), now: T0 })).toThrow(/32 bytes/);
    expect(() => issueSessionToken("0.0.x", { secret: SECRET, now: T0 })).toThrow(/account ID/);
  });
});

describe("sessionSecretFromEnv", () => {
  it("reads API_SESSION_SECRET and requires 32 bytes", () => {
    expect(sessionSecretFromEnv({ API_SESSION_SECRET: SECRET.toString("utf8") })).toEqual(SECRET);
    expect(() => sessionSecretFromEnv({})).toThrow(/API_SESSION_SECRET is not set/);
    expect(() => sessionSecretFromEnv({ API_SESSION_SECRET: "too-short" })).toThrow(/at least 32 bytes/);
  });
});
