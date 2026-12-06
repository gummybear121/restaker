/**
 * A small TTL + LRU cache with in-flight de-duplication, for the checker's per-account mirror reads.
 *
 * - A result is reused for `ttlMs` (default 30 s, matching the check route's `private, max-age=30`)
 *   from the moment it arrived, then fetched again.
 * - At most `maxEntries` results are kept (default 1,000); the least recently used goes first.
 * - Concurrent calls for the same key while a fetch is running share that one fetch, success or
 *   failure, so N simultaneous checks of one account cost one mirror call.
 * - Failures are not cached unless `cacheError` says so (e.g. "every source said 404"), and then only
 *   for `errorTtlMs` (default 10 s): that stops a loop of lookups of one unknown account from
 *   reaching the mirror each time, without hiding an account created a moment later for long.
 */
export interface CachedFetchOptions {
  ttlMs?: number;
  maxEntries?: number;
  /** Failures to remember, e.g. a definite 404. Default: none. */
  cacheError?: (err: unknown) => boolean;
  errorTtlMs?: number;
  now?: () => Date;
}

export interface CachedFetch<T> {
  (key: string): Promise<T>;
  /** Results held now (expired ones are dropped lazily). */
  readonly size: number;
  /** Fetches running now. */
  readonly inflight: number;
  delete(key: string): boolean;
  clear(): void;
}

type Entry<T> = { ok: true; value: T; expiresAt: number } | { ok: false; error: unknown; expiresAt: number };

export const DEFAULT_CHECK_CACHE_TTL_MS = 30_000;
const DEFAULT_MAX_ENTRIES = 1_000;
const DEFAULT_ERROR_TTL_MS = 10_000;

export function cachedAccountFetch<T>(
  fetch: (key: string) => Promise<T>,
  opts: CachedFetchOptions = {},
): CachedFetch<T> {
  const ttlMs = opts.ttlMs ?? DEFAULT_CHECK_CACHE_TTL_MS;
  const errorTtlMs = opts.errorTtlMs ?? DEFAULT_ERROR_TTL_MS;
  const maxEntries = opts.maxEntries ?? DEFAULT_MAX_ENTRIES;
  const cacheError = opts.cacheError ?? (() => false);
  const now = opts.now ?? (() => new Date());
  if (!(ttlMs >= 0) || !(errorTtlMs >= 0)) throw new Error("cache TTLs must be >= 0");
  if (!Number.isInteger(maxEntries) || maxEntries < 1) throw new Error("maxEntries must be an integer >= 1");

  const entries = new Map<string, Entry<T>>();
  const pending = new Map<string, Promise<T>>();

  function remember(key: string, entry: Entry<T>): void {
    entries.delete(key);
    entries.set(key, entry);
    for (const k of entries.keys()) {
      if (entries.size <= maxEntries) break;
      entries.delete(k);
    }
  }

  function get(key: string): Promise<T> {
    const t = now().getTime();
    const hit = entries.get(key);
    if (hit) {
      entries.delete(key);
      if (t < hit.expiresAt) {
        entries.set(key, hit); // most recently used
        return hit.ok ? Promise.resolve(hit.value) : Promise.reject(hit.error);
      }
    }
    const running = pending.get(key);
    if (running) return running;

    let started: Promise<T>;
    try {
      started = fetch(key);
    } catch (err) {
      started = Promise.reject(err);
    }
    const p = started
      .then(
        (value) => {
          if (ttlMs > 0) remember(key, { ok: true, value, expiresAt: now().getTime() + ttlMs });
          return value;
        },
        (error: unknown) => {
          if (errorTtlMs > 0 && cacheError(error)) {
            remember(key, { ok: false, error, expiresAt: now().getTime() + errorTtlMs });
          }
          throw error;
        },
      )
      .finally(() => {
        if (pending.get(key) === p) pending.delete(key);
      });
    pending.set(key, p);
    return p;
  }

  return Object.defineProperties(get, {
    size: { get: () => entries.size, enumerable: true },
    inflight: { get: () => pending.size, enumerable: true },
    delete: { value: (key: string) => entries.delete(key) },
    clear: { value: () => entries.clear() },
  }) as CachedFetch<T>;
}
