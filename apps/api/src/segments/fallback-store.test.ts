import { describe, expect, it } from "vitest";
import { firstStoreWithScan } from "./fallback-store.ts";
import type { SegmentStore } from "./routes.ts";

const empty: SegmentStore = { latest: async () => undefined };
const scan = (id: string): SegmentStore => ({ latest: async () => ({ id }) as never });

describe("firstStoreWithScan", () => {
  it("falls back to the published snapshot while the database has no crawl", async () => {
    expect(await firstStoreWithScan(empty, scan("published")).latest()).toEqual({ id: "published" });
  });
  it("prefers the database's own crawl once it has one", async () => {
    expect(await firstStoreWithScan(scan("db"), scan("published")).latest()).toEqual({ id: "db" });
  });
  it("has nothing when no store has a scan", async () => {
    expect(await firstStoreWithScan(empty, empty).latest()).toBeUndefined();
  });
});
