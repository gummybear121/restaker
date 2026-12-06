import { describe, expect, it } from "vitest";
import { cachedAccountFetch } from "./cache.ts";

function clock(start = Date.UTC(2026, 11, 6)) {
  let t = start;
  return { now: () => new Date(t), advance: (ms: number) => void (t += ms) };
}

/** An underlying fetch that counts calls and resolves or rejects when the test says so. */
function controlled<T>() {
  const calls: string[] = [];
  const waiting: { resolve: (v: T) => void; reject: (e: unknown) => void }[] = [];
  const fetch = (key: string) => {
    calls.push(key);
    return new Promise<T>((resolve, reject) => waiting.push({ resolve, reject }));
  };
  return { fetch, calls, waiting };
}

class NotFound extends Error {}

describe("cachedAccountFetch", () => {
  it("serves a hit within the TTL and fetches again after it (default 30 s)", async () => {
    const c = clock();
    let n = 0;
    const calls: string[] = [];
    const get = cachedAccountFetch(
      async (id) => {
        calls.push(id);
        return { id, n: ++n };
      },
      { now: c.now },
    );
    expect(await get("0.0.1")).toEqual({ id: "0.0.1", n: 1 });
    c.advance(29_999);
    expect(await get("0.0.1")).toEqual({ id: "0.0.1", n: 1 });
    expect(calls).toEqual(["0.0.1"]);
    c.advance(1);
    expect(await get("0.0.1")).toEqual({ id: "0.0.1", n: 2 });
    expect(calls).toEqual(["0.0.1", "0.0.1"]);
    expect(await get("0.0.2")).toEqual({ id: "0.0.2", n: 3 });
  });

  it("N concurrent calls for one key share one underlying call", async () => {
    const c = clock();
    const u = controlled<string>();
    const get = cachedAccountFetch(u.fetch, { now: c.now });
    const all = Promise.all(Array.from({ length: 50 }, () => get("0.0.7")));
    expect(u.calls).toEqual(["0.0.7"]);
    expect(get.inflight).toBe(1);
    u.waiting[0]?.resolve("account 0.0.7");
    expect(await all).toEqual(Array<string>(50).fill("account 0.0.7"));
    expect(get.inflight).toBe(0);
    expect(get.size).toBe(1);
    await get("0.0.7");
    expect(u.calls).toHaveLength(1);
  });

  it("a shared failure reaches every waiter and is not cached by default", async () => {
    const c = clock();
    const u = controlled<string>();
    const get = cachedAccountFetch(u.fetch, { now: c.now });
    const waiters = Array.from({ length: 5 }, () => get("0.0.9"));
    u.waiting[0]?.reject(new Error("mirror down"));
    for (const w of waiters) await expect(w).rejects.toThrow("mirror down");
    expect(get.size).toBe(0);
    const again = get("0.0.9");
    expect(u.calls).toHaveLength(2);
    u.waiting[1]?.resolve("ok");
    expect(await again).toBe("ok");
  });

  it("caches a failure cacheError accepts, for errorTtlMs only", async () => {
    const c = clock();
    let calls = 0;
    const get = cachedAccountFetch(
      async () => {
        calls++;
        throw new NotFound("no such account");
      },
      { now: c.now, cacheError: (e) => e instanceof NotFound, errorTtlMs: 5_000 },
    );
    await expect(get("0.0.404")).rejects.toBeInstanceOf(NotFound);
    await expect(get("0.0.404")).rejects.toBeInstanceOf(NotFound);
    expect(calls).toBe(1);
    c.advance(5_000);
    await expect(get("0.0.404")).rejects.toBeInstanceOf(NotFound);
    expect(calls).toBe(2);
  });

  it("a synchronous throw becomes a rejection", async () => {
    const get = cachedAccountFetch<string>(() => {
      throw new Error("bad");
    });
    await expect(get("x")).rejects.toThrow("bad");
    expect(get.inflight).toBe(0);
  });

  it("holds at most maxEntries, evicting the least recently used", async () => {
    const c = clock();
    const calls: string[] = [];
    const get = cachedAccountFetch(
      async (id) => {
        calls.push(id);
        return id;
      },
      { now: c.now, maxEntries: 3 },
    );
    for (const id of ["a", "b", "c"]) await get(id);
    await get("a"); // a is now the most recently used
    await get("d"); // evicts b
    expect(get.size).toBe(3);
    calls.length = 0;
    for (const id of ["a", "c", "d"]) await get(id);
    expect(calls).toEqual([]);
    await get("b");
    expect(calls).toEqual(["b"]);
    for (let i = 0; i < 1_000; i++) await get(`k${i}`);
    expect(get.size).toBe(3);
  });

  it("delete and clear drop entries", async () => {
    let n = 0;
    const get = cachedAccountFetch(async () => ++n);
    await get("a");
    await get("b");
    expect(get.delete("a")).toBe(true);
    expect(await get("a")).toBe(3);
    get.clear();
    expect(get.size).toBe(0);
  });
});
