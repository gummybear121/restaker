import Fastify from "fastify";
import { describe, expect, it } from "vitest";
import { MemoryChallengeStore } from "./challenge.ts";
import { registerAuthRoutes } from "./routes.ts";
import { verifySessionToken } from "./session.ts";
import type { TestKey } from "./test-support.ts";
import {
  archivedAccount,
  archivedAccountWithKey,
  ECDSA_ACCOUNT,
  ED25519_ACCOUNT,
  keyListHex,
  newEd25519,
  walletSign,
} from "./test-support.ts";

const SECRET = Buffer.from("test-session-secret-0123456789abcdef", "utf8");
const T0 = new Date("2026-12-06T12:00:00.000Z");

interface ChallengeBody {
  challengeId: string;
  accountId: string;
  message: string;
  nonce: string;
  issuedAt: string;
  expiresAt: string;
}

/** `accounts` are real archived records; tests that sign replace only their `key` (see test-support). */
function server(accounts: Record<string, unknown>, opts: { failMirror?: boolean } = {}) {
  let clock = T0;
  const app = Fastify({ bodyLimit: 4_096 });
  registerAuthRoutes(app, {
    domain: "restaker.app",
    network: "mainnet",
    sessionSecret: SECRET,
    store: new MemoryChallengeStore({ now: () => clock }),
    now: () => clock,
    loadAccount: async (id) => {
      if (opts.failMirror === true) throw new Error("mirror down");
      if (!(id in accounts)) throw new Error(`404 ${id}`);
      return accounts[id];
    },
  });
  return {
    app,
    advance: (ms: number) => {
      clock = new Date(clock.getTime() + ms);
    },
    challenge: async (accountId: string) => {
      const res = await app.inject({ method: "POST", url: "/v1/auth/challenge", payload: { accountId } });
      expect(res.statusCode).toBe(200);
      return res.json<ChallengeBody>();
    },
    verify: (payload: Record<string, unknown>) =>
      app.inject({ method: "POST", url: "/v1/auth/verify", payload }),
  };
}

function ed25519Account(key: TestKey) {
  return { [ED25519_ACCOUNT]: archivedAccountWithKey(ED25519_ACCOUNT, { _type: "ED25519", key: key.hex }) };
}

describe("POST /v1/auth/challenge", () => {
  it("issues a 5-minute challenge for the account", async () => {
    const s = server({});
    const res = await s.app.inject({
      method: "POST",
      url: "/v1/auth/challenge",
      payload: { accountId: ED25519_ACCOUNT },
    });
    expect(res.statusCode).toBe(200);
    expect(res.headers["cache-control"]).toBe("no-store");
    const body = res.json<ChallengeBody>();
    expect(body).toMatchObject({
      accountId: ED25519_ACCOUNT,
      issuedAt: "2026-12-06T12:00:00.000Z",
      expiresAt: "2026-12-06T12:05:00.000Z",
    });
    expect(body.message).toContain(
      `restaker.app wants you to sign in to Restaker with your Hedera account:\n${ED25519_ACCOUNT}\n`,
    );
    expect(body.message).toContain(`Nonce: ${body.nonce}`);
  });

  it("refuses a malformed account ID", async () => {
    const s = server({});
    for (const payload of [{ accountId: "0.0.abc" }, {}, { accountId: 7 }]) {
      const res = await s.app.inject({ method: "POST", url: "/v1/auth/challenge", payload });
      expect(res.statusCode).toBe(400);
      expect(res.json()).toMatchObject({ error: "invalid_request" });
    }
  });
});

describe("POST /v1/auth/verify", () => {
  it("signs in with an Ed25519 wallet signature and returns a 12-hour session token", async () => {
    const key = newEd25519();
    const s = server(ed25519Account(key));
    const c = await s.challenge(ED25519_ACCOUNT);
    const res = await s.verify({
      challengeId: c.challengeId,
      signature: walletSign(key, c.message),
      message: c.message,
    });
    expect(res.statusCode).toBe(200);
    expect(res.headers["cache-control"]).toBe("no-store");
    const body = res.json<{ token: string; accountId: string; expiresAt: string }>();
    expect(body).toMatchObject({ accountId: ED25519_ACCOUNT, expiresAt: "2026-12-07T00:00:00.000Z" });
    const session = verifySessionToken(body.token, { secret: SECRET, now: T0 });
    expect(session.ok && session.claims.accountId).toBe(ED25519_ACCOUNT);
  });

  it("refuses a signature by another key (wrong account)", async () => {
    const key = newEd25519();
    const s = server(ed25519Account(key));
    const c = await s.challenge(ED25519_ACCOUNT);
    const res = await s.verify({
      challengeId: c.challengeId,
      signature: walletSign(newEd25519(), c.message),
    });
    expect(res.statusCode).toBe(401);
    expect(res.json()).toMatchObject({ error: "bad_signature" });
  });

  it("refuses an expired challenge", async () => {
    const key = newEd25519();
    const s = server(ed25519Account(key));
    const c = await s.challenge(ED25519_ACCOUNT);
    s.advance(5 * 60 * 1000);
    const res = await s.verify({ challengeId: c.challengeId, signature: walletSign(key, c.message) });
    expect(res.statusCode).toBe(401);
    expect(res.json()).toMatchObject({ error: "challenge_expired" });
  });

  it("refuses a replayed response", async () => {
    const key = newEd25519();
    const s = server(ed25519Account(key));
    const c = await s.challenge(ED25519_ACCOUNT);
    const payload = { challengeId: c.challengeId, signature: walletSign(key, c.message) };
    expect((await s.verify(payload)).statusCode).toBe(200);
    const again = await s.verify(payload);
    expect(again.statusCode).toBe(401);
    expect(again.json()).toMatchObject({ error: "unknown_challenge" });
  });

  it("refuses tampered text", async () => {
    const key = newEd25519();
    const s = server(ed25519Account(key));
    const c = await s.challenge(ED25519_ACCOUNT);
    const tampered = c.message.replace(ED25519_ACCOUNT, "0.0.2");
    const res = await s.verify({ challengeId: c.challengeId, signature: walletSign(key, tampered) });
    expect(res.statusCode).toBe(401);
    expect(res.json()).toMatchObject({ error: "bad_signature" });

    const c2 = await s.challenge(ED25519_ACCOUNT);
    const res2 = await s.verify({
      challengeId: c2.challengeId,
      signature: walletSign(key, tampered),
      message: tampered,
    });
    expect(res2.json()).toMatchObject({ error: "message_mismatch" });
  });

  it("refuses a KeyList account with a clear reason", async () => {
    const a = newEd25519();
    const b = newEd25519();
    const s = server({
      [ED25519_ACCOUNT]: archivedAccountWithKey(ED25519_ACCOUNT, {
        _type: "ProtobufEncoded",
        key: keyListHex(a.raw, b.raw),
      }),
    });
    const c = await s.challenge(ED25519_ACCOUNT);
    const res = await s.verify({ challengeId: c.challengeId, signature: walletSign(a, c.message) });
    expect(res.statusCode).toBe(401);
    expect(res.json()).toMatchObject({ error: "key_list_not_supported" });
  });

  it("refuses the real ECDSA account as not supported yet", async () => {
    const s = server({ [ECDSA_ACCOUNT]: archivedAccount(ECDSA_ACCOUNT) });
    const c = await s.challenge(ECDSA_ACCOUNT);
    const res = await s.verify({
      challengeId: c.challengeId,
      signature: walletSign(newEd25519(), c.message),
    });
    expect(res.statusCode).toBe(401);
    expect(res.json()).toMatchObject({ error: "ecdsa_not_supported_yet" });
  });

  it("answers 503 when the mirror cannot be read and 400 on a malformed body", async () => {
    const key = newEd25519();
    const s = server(ed25519Account(key), { failMirror: true });
    const c = await s.challenge(ED25519_ACCOUNT);
    const res = await s.verify({ challengeId: c.challengeId, signature: walletSign(key, c.message) });
    expect(res.statusCode).toBe(503);
    expect(res.json()).toMatchObject({ error: "account_unavailable" });

    const bad = await s.verify({ challengeId: c.challengeId });
    expect(bad.statusCode).toBe(400);
    expect(bad.json()).toMatchObject({ error: "invalid_request" });
  });
});
