import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { StakeNetwork } from "@restaker/core";
import type { ChallengeStore, VerifyFailureReason } from "./challenge.ts";
import {
  ACCOUNT_ID_PATTERN,
  issueChallenge,
  MemoryChallengeStore,
  verifyChallengeResponse,
} from "./challenge.ts";
import { issueSessionToken } from "./session.ts";

/**
 * Sign-in by a wallet-signed challenge (build plan Phase 3 task B2):
 * POST /v1/auth/challenge {accountId} issues the text to sign with hedera_signMessage;
 * POST /v1/auth/verify {challengeId, signature[, message]} checks the returned base64 SignatureMap
 * against the account's mirror key and issues a 12-hour session token.
 */
export interface AuthRouteOptions {
  /** Host name shown in the challenge text, e.g. "restaker.app". */
  domain: string;
  network: StakeNetwork;
  /** HMAC key for session tokens (see sessionSecretFromEnv), at least 32 bytes. */
  sessionSecret: Uint8Array;
  /** Returns the raw mirror account record, `key` included (the core AccountSchema strips it). */
  loadAccount: (accountId: string) => Promise<unknown>;
  /** Defaults to an in-memory store, which is per process. */
  store?: ChallengeStore;
  now?: () => Date;
}

const ChallengeRequestSchema = z.object({ accountId: z.string().regex(ACCOUNT_ID_PATTERN) });
const VerifyRequestSchema = z.object({
  challengeId: z.string().min(1).max(64),
  signature: z.string().min(1).max(2_048),
  message: z.string().max(2_048).optional(),
});

const issues = (err: z.ZodError) => err.issues.map((i) => `${i.path.join(".") || "(body)"}: ${i.message}`);

function statusFor(reason: VerifyFailureReason): number {
  return reason === "account_unavailable" ? 503 : 401;
}

export function registerAuthRoutes(app: FastifyInstance, opts: AuthRouteOptions): void {
  const now = opts.now ?? (() => new Date());
  const store = opts.store ?? new MemoryChallengeStore({ now });

  app.post("/v1/auth/challenge", async (req, reply) => {
    void reply.header("cache-control", "no-store");
    const body = ChallengeRequestSchema.safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: "invalid_request", issues: issues(body.error) });
    const c = issueChallenge({
      accountId: body.data.accountId,
      domain: opts.domain,
      network: opts.network,
      now: now(),
    });
    await store.put(c);
    return {
      challengeId: c.id,
      accountId: c.accountId,
      message: c.message,
      nonce: c.nonce,
      issuedAt: c.issuedAt.toISOString(),
      expiresAt: c.expiresAt.toISOString(),
    };
  });

  app.post("/v1/auth/verify", async (req, reply) => {
    void reply.header("cache-control", "no-store");
    const body = VerifyRequestSchema.safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: "invalid_request", issues: issues(body.error) });
    const { challengeId, signature, message } = body.data;
    const result = await verifyChallengeResponse(
      message === undefined ? { challengeId, signature } : { challengeId, signature, message },
      { store, loadAccount: opts.loadAccount, now },
    );
    if (!result.ok) {
      if (result.reason === "account_unavailable") req.log.error({ challengeId }, result.message);
      return reply.code(statusFor(result.reason)).send({ error: result.reason, message: result.message });
    }
    const { token, claims } = issueSessionToken(result.accountId, { secret: opts.sessionSecret, now: now() });
    return {
      token,
      accountId: claims.accountId,
      issuedAt: claims.issuedAt.toISOString(),
      expiresAt: claims.expiresAt.toISOString(),
    };
  });
}
