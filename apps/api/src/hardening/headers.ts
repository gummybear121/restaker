import type { FastifyReply, FastifyRequest, FastifyServerOptions } from "fastify";

/**
 * Response headers for a JSON-only API. Set on every response (errors, 404s and 429s included) unless
 * the route already set the header itself, e.g. a route that must be embeddable cross-origin.
 */
export const SECURITY_HEADERS: Readonly<Record<string, string>> = {
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "x-frame-options": "DENY",
  "cross-origin-resource-policy": "same-site",
  // The API never serves a document, so nothing may load or frame one of its responses.
  "content-security-policy": "default-src 'none'; frame-ancestors 'none'",
};

export interface SecurityHeadersOptions {
  /** Added to, or replacing, SECURITY_HEADERS. A value of `false` drops that header. */
  headers?: Record<string, string | false>;
}

/** The onSend hook: `app.addHook("onSend", securityHeadersHook())`. */
export function securityHeadersHook(opts: SecurityHeadersOptions = {}) {
  const headers: [string, string][] = [];
  for (const [name, value] of Object.entries({ ...SECURITY_HEADERS, ...opts.headers })) {
    if (value !== false) headers.push([name.toLowerCase(), value]);
  }
  return async (_req: FastifyRequest, reply: FastifyReply, payload: unknown): Promise<unknown> => {
    for (const [name, value] of headers) {
      if (!reply.hasHeader(name)) void reply.header(name, value);
    }
    // Fastify never sets it; this guards against a plugin or proxy-style handler that does.
    reply.removeHeader("x-powered-by");
    reply.removeHeader("server");
    return payload;
  };
}

export interface ServerLimits {
  /** Largest request body, bytes. Default 4,096 (what buildServer uses; every body is a small JSON object). */
  bodyLimit?: number;
  /**
   * Time to receive a whole request, headers and body (Node's server.requestTimeout): stops
   * slow-loris uploads. Default 10 s. Not handler time.
   */
  requestTimeoutMs?: number;
  /**
   * Handler deadline: past it Fastify answers 503 FST_ERR_HANDLER_TIMEOUT and aborts request.signal.
   * Default 30 s. A mirror call with retries and failover can take longer (15 s per attempt, up to 5
   * attempts per source), so this is what bounds a request stuck behind a slow mirror.
   */
  handlerTimeoutMs?: number;
  /**
   * Idle-socket timeout (Node's server.setTimeout). Default 0, Fastify's: off, because a socket is
   * idle while its handler waits on the mirror. requestTimeout and handlerTimeout cover the rest.
   */
  connectionTimeoutMs?: number;
  /** Keep-alive idle time. Fastify's default is 72 s; behind a load balancer keep it above the LB's idle timeout. */
  keepAliveTimeoutMs?: number;
  /** Longest path parameter. Fastify's default is 100; an account ID is at most 23 characters. */
  maxParamLength?: number;
  /**
   * Fastify's trustProxy, for the real client IP behind a proxy (see rate-limit.ts): the proxy's
   * addresses or CIDRs, comma-separated (e.g. "10.0.0.0/8"), or true. Unset: false. A hop count is
   * not offered: Fastify 5.12.8 treats a number as "trust nothing" (it cannot check the peer).
   */
  trustProxy?: boolean | string;
}

export const DEFAULT_SERVER_LIMITS = {
  bodyLimit: 4_096,
  requestTimeoutMs: 10_000,
  handlerTimeoutMs: 30_000,
} as const;

type LimitOptions = Pick<
  FastifyServerOptions,
  | "bodyLimit"
  | "requestTimeout"
  | "handlerTimeout"
  | "connectionTimeout"
  | "keepAliveTimeout"
  | "maxParamLength"
  | "trustProxy"
>;

/**
 * Fastify server options for timeouts and body size, to spread into the Fastify() call:
 * `Fastify({ logger, ...serverLimits(limits) })`. They are construction-time options; they cannot be
 * changed on a built instance.
 */
export function serverLimits(opts: ServerLimits = {}): LimitOptions {
  const out: LimitOptions = {
    bodyLimit: opts.bodyLimit ?? DEFAULT_SERVER_LIMITS.bodyLimit,
    requestTimeout: opts.requestTimeoutMs ?? DEFAULT_SERVER_LIMITS.requestTimeoutMs,
    handlerTimeout: opts.handlerTimeoutMs ?? DEFAULT_SERVER_LIMITS.handlerTimeoutMs,
  };
  for (const [name, v] of Object.entries(out)) {
    if (!Number.isInteger(v) || (v as number) < 0) throw new Error(`${name} must be an integer >= 0`);
  }
  if (opts.connectionTimeoutMs !== undefined) out.connectionTimeout = opts.connectionTimeoutMs;
  if (opts.keepAliveTimeoutMs !== undefined) out.keepAliveTimeout = opts.keepAliveTimeoutMs;
  if (opts.maxParamLength !== undefined) out.maxParamLength = opts.maxParamLength;
  if (opts.trustProxy !== undefined) out.trustProxy = opts.trustProxy;
  return out;
}
