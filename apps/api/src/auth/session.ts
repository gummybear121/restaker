/**
 * Session tokens issued after a successful wallet sign-in (build plan Phase 3 task B2).
 *
 * Format: `v1.<base64url(JSON payload)>.<base64url(HMAC-SHA256(secret, "v1." + payload))>`.
 * Payload: `{ acc, iat, exp }`, account ID and epoch milliseconds. The secret comes from the env
 * variable API_SESSION_SECRET. The MAC is compared in constant time.
 */
import { createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { ACCOUNT_ID_PATTERN } from "./challenge.ts";

export const SESSION_TTL_MS = 12 * 60 * 60 * 1000;
export const SESSION_SECRET_ENV = "API_SESSION_SECRET";
const MIN_SECRET_BYTES = 32;
const VERSION = "v1";

export interface SessionClaims {
  accountId: string;
  issuedAt: Date;
  expiresAt: Date;
}

export type SessionVerifyResult =
  | { ok: true; claims: SessionClaims }
  | { ok: false; reason: "malformed_token" | "bad_token_signature" | "token_expired" };

/** Reads API_SESSION_SECRET (UTF-8, at least 32 bytes). Throws if missing or short. */
export function sessionSecretFromEnv(
  env: Readonly<Record<string, string | undefined>> = process.env,
): Buffer {
  const raw = env[SESSION_SECRET_ENV];
  if (raw === undefined || raw === "") throw new Error(`${SESSION_SECRET_ENV} is not set`);
  const secret = Buffer.from(raw, "utf8");
  if (secret.length < MIN_SECRET_BYTES) {
    throw new Error(`${SESSION_SECRET_ENV} must be at least ${MIN_SECRET_BYTES} bytes`);
  }
  return secret;
}

function mac(secret: Uint8Array, signingInput: string): Buffer {
  return createHmac("sha256", secret).update(signingInput, "utf8").digest();
}

function checkSecret(secret: Uint8Array): void {
  if (secret.length < MIN_SECRET_BYTES)
    throw new Error(`session secret must be at least ${MIN_SECRET_BYTES} bytes`);
}

export function issueSessionToken(
  accountId: string,
  opts: { secret: Uint8Array; now: Date; ttlMs?: number },
): { token: string; claims: SessionClaims } {
  checkSecret(opts.secret);
  if (!ACCOUNT_ID_PATTERN.test(accountId)) throw new Error(`not an account ID: ${accountId}`);
  const iat = opts.now.getTime();
  const exp = iat + (opts.ttlMs ?? SESSION_TTL_MS);
  const payload = Buffer.from(JSON.stringify({ acc: accountId, iat, exp }), "utf8").toString("base64url");
  const signingInput = `${VERSION}.${payload}`;
  const token = `${signingInput}.${mac(opts.secret, signingInput).toString("base64url")}`;
  return { token, claims: { accountId, issuedAt: new Date(iat), expiresAt: new Date(exp) } };
}

const PayloadSchema = z.object({
  acc: z.string().regex(ACCOUNT_ID_PATTERN),
  iat: z.number().int().nonnegative(),
  exp: z.number().int().nonnegative(),
});
const B64URL = /^[A-Za-z0-9_-]+$/;
const MAX_TOKEN_CHARS = 512;

export function verifySessionToken(
  token: string,
  opts: { secret: Uint8Array; now: Date },
): SessionVerifyResult {
  checkSecret(opts.secret);
  if (token.length > MAX_TOKEN_CHARS) return { ok: false, reason: "malformed_token" };
  const parts = token.split(".");
  const [version, payload, sig] = parts;
  if (parts.length !== 3 || version !== VERSION || payload === undefined || sig === undefined) {
    return { ok: false, reason: "malformed_token" };
  }
  if (!B64URL.test(payload) || !B64URL.test(sig)) return { ok: false, reason: "malformed_token" };

  const expected = mac(opts.secret, `${version}.${payload}`);
  const given = Buffer.from(sig, "base64url");
  // Lengths are public (always 32 for a real token); timingSafeEqual needs equal lengths.
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
    return { ok: false, reason: "bad_token_signature" };
  }

  let json: unknown;
  try {
    json = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
  } catch {
    return { ok: false, reason: "malformed_token" };
  }
  const claims = PayloadSchema.safeParse(json);
  if (!claims.success || claims.data.exp < claims.data.iat) return { ok: false, reason: "malformed_token" };
  if (opts.now.getTime() >= claims.data.exp) return { ok: false, reason: "token_expired" };
  return {
    ok: true,
    claims: {
      accountId: claims.data.acc,
      issuedAt: new Date(claims.data.iat),
      expiresAt: new Date(claims.data.exp),
    },
  };
}
