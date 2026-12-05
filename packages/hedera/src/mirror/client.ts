/**
 * Mirror-node REST client.
 *
 * Returns response bodies as text, never parsed objects: the archive stores and hashes the
 * exact bytes, and parsing goes through @restaker/core's lossless parser.
 */

export interface MirrorSource {
  /** Short name recorded with every snapshot (`src` in the HCS snapshot message). */
  name: string;
  /** Base URL up to, not including, /api/v1. */
  baseUrl: string;
  headers?: Record<string, string>;
}

export const PUBLIC_MAINNET_MIRROR: MirrorSource = {
  name: "public-mainnet",
  baseUrl: "https://mainnet-public.mirrornode.hedera.com",
};

/** Free public testnet mirror (no SLA). Used by apps/api while moves run on testnet (V1, V12). */
export const PUBLIC_TESTNET_MIRROR: MirrorSource = {
  name: "public-testnet",
  baseUrl: "https://testnet.mirrornode.hedera.com",
};

export function publicMirror(network: "mainnet" | "testnet"): MirrorSource {
  return network === "mainnet" ? PUBLIC_MAINNET_MIRROR : PUBLIC_TESTNET_MIRROR;
}

export interface MirrorResponse {
  source: string;
  url: string;
  status: number;
  fetchedAt: Date;
  text: string;
}

export class MirrorHttpError extends Error {
  override name = "MirrorHttpError";
  readonly url: string;
  readonly status: number;
  readonly retryAfterMs: number | undefined;

  constructor(url: string, status: number, retryAfterMs: number | undefined, body: string) {
    super(`GET ${url} → ${status}: ${body.slice(0, 200)}`);
    this.url = url;
    this.status = status;
    this.retryAfterMs = retryAfterMs;
  }

  /** 429 and 5xx are worth retrying; other statuses are our bug or a missing entity. */
  get retryable(): boolean {
    return this.status === 429 || this.status >= 500;
  }
}

export interface MirrorClientOptions {
  /** Request timeout per attempt. */
  timeoutMs?: number;
  fetch?: typeof fetch;
}

function parseRetryAfter(value: string | null): number | undefined {
  if (!value) return undefined;
  const secs = Number(value);
  if (Number.isFinite(secs) && secs >= 0) return secs * 1000;
  const at = Date.parse(value);
  return Number.isNaN(at) ? undefined : Math.max(0, at - Date.now());
}

/** One HTTP GET against one source. Throws MirrorHttpError on a non-2xx status. */
export async function mirrorGet(
  source: MirrorSource,
  path: string,
  opts: MirrorClientOptions = {},
): Promise<MirrorResponse> {
  if (!path.startsWith("/api/v1/")) throw new Error(`mirror path must start with /api/v1/: ${path}`);
  const url = `${source.baseUrl.replace(/\/$/, "")}${path}`;
  const res = await (opts.fetch ?? fetch)(url, {
    headers: { accept: "application/json", ...source.headers },
    signal: AbortSignal.timeout(opts.timeoutMs ?? 15_000),
  });
  const text = await res.text();
  if (!res.ok) {
    throw new MirrorHttpError(url, res.status, parseRetryAfter(res.headers.get("retry-after")), text);
  }
  return { source: source.name, url, status: res.status, fetchedAt: new Date(), text };
}

/**
 * Follows `links.next` from a first page until it is null. The mirror returns next links as
 * paths, so they are re-resolved against the same source. Guards against loops.
 */
export async function mirrorGetAllPages(
  get: (path: string) => Promise<MirrorResponse>,
  firstPath: string,
  maxPages = 1_000,
): Promise<MirrorResponse[]> {
  const pages: MirrorResponse[] = [];
  const seen = new Set<string>();
  let next: string | null = firstPath;
  while (next) {
    if (seen.has(next)) throw new Error(`pagination loop at ${next}`);
    if (pages.length >= maxPages) throw new Error(`more than ${maxPages} pages from ${firstPath}`);
    seen.add(next);
    const page = await get(next);
    pages.push(page);
    next = nextLink(page.text);
  }
  return pages;
}

/** Extracts links.next without a full parse (amounts are irrelevant here). */
export function nextLink(text: string): string | null {
  const body = JSON.parse(text) as { links?: { next?: unknown } };
  const next = body.links?.next;
  if (next === undefined || next === null) return null;
  if (typeof next !== "string") throw new Error("links.next is not a string");
  return next;
}
