import type { CheckResult, NodeHealth, Wire } from "@restaker/core";

/** Server-side calls to the Fastify API. Browsers reach it through the /api rewrite instead. */
const ORIGIN = process.env["RESTAKER_API_ORIGIN"] ?? "http://127.0.0.1:3001";

export interface SnapshotMeta {
  network: "mainnet";
  period: number;
  date: string;
  sha256: string;
  fetchedAt: string;
  current: boolean;
}

export type NodesResponse = { snapshot: SnapshotMeta } & Wire<NodeHealth>;
export interface CheckResponse {
  snapshot: SnapshotMeta;
  result: Wire<CheckResult>;
}

/**
 * GET /v1/mainnet/segments (apps/api/src/segments/routes.ts): public totals from the newest account
 * crawl of mainnet accounts holding at least 10,000 HBAR. Served only when the API has a database; a
 * small bucket's count is "<5" and a withheld stake is null.
 */
export interface SegmentsResponse {
  scanId: string;
  period: number;
  scannedAt: string;
  segments: {
    segment: string;
    accounts: number | "<5";
    stakeTinybar: string | null;
    /** Rewards the segment's accounts miss in a year at the crawl's rates; null when not stored or withheld. */
    lossPerYearTinybar?: string | null;
  }[];
  /** Null where a total would expose a withheld bucket by subtraction. */
  totals: { accounts: number | null; stakeTinybar: string | null; lossPerYearTinybar?: string | null };
}

export type ApiResult<T> = { ok: true; data: T } | { ok: false; status: number; message: string };

export async function apiGet<T>(path: string): Promise<ApiResult<T>> {
  let res: Response;
  try {
    res = await fetch(`${ORIGIN}${path}`, { cache: "no-store", signal: AbortSignal.timeout(20_000) });
  } catch {
    return { ok: false, status: 0, message: "The Restaker API is not reachable right now." };
  }
  const body = (await res.json().catch(() => ({}))) as { message?: string; error?: string };
  if (!res.ok) {
    const message =
      res.status === 503
        ? "The Hedera mirror node is not answering right now. Try again in a minute."
        : (body.message ?? body.error ?? `HTTP ${res.status}`);
    return { ok: false, status: res.status, message };
  }
  return { ok: true, data: body as T };
}
