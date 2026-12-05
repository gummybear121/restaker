import { MirrorHttpError } from "./client.ts";

export interface RetryOptions {
  /** Total attempts including the first. */
  maxAttempts?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  sleep?: (ms: number) => Promise<void>;
  /** Returns a number in [0, 1); used for jitter. */
  random?: () => number;
  onRetry?: (info: { attempt: number; delayMs: number; error: unknown }) => void;
}

export const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** 429, 5xx, timeouts and connection failures are transient; everything else is final. */
export function isTransient(error: unknown): boolean {
  if (error instanceof MirrorHttpError) return error.retryable;
  if (error instanceof Error) {
    return error.name === "TimeoutError" || error.name === "AbortError" || error.message === "fetch failed";
  }
  return false;
}

/**
 * Runs fn, retrying transient failures with exponential backoff and jitter
 * (delay = min(max, base × 2^(attempt−1)) × [0.5, 1)). A Retry-After header wins when longer.
 */
export async function withRetry<T>(fn: () => Promise<T>, opts: RetryOptions = {}): Promise<T> {
  const maxAttempts = opts.maxAttempts ?? 5;
  const base = opts.baseDelayMs ?? 500;
  const max = opts.maxDelayMs ?? 30_000;
  const sleep = opts.sleep ?? defaultSleep;
  const random = opts.random ?? Math.random;
  for (let attempt = 1; ; attempt++) {
    try {
      return await fn();
    } catch (error) {
      if (attempt >= maxAttempts || !isTransient(error)) throw error;
      const backoff = Math.min(max, base * 2 ** (attempt - 1)) * (0.5 + random() / 2);
      const retryAfter = error instanceof MirrorHttpError ? (error.retryAfterMs ?? 0) : 0;
      const delayMs = Math.ceil(Math.max(backoff, Math.min(retryAfter, max)));
      opts.onRetry?.({ attempt, delayMs, error });
      await sleep(delayMs);
    }
  }
}
