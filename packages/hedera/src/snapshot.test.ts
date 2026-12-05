import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { periodRoutes, startReplayServer, type ReplayServer } from "../test/replay-server.ts";
import { Mirror } from "./mirror/failover.ts";
import { fetchSnapshot, sha256Hex, snapshotDigest, WrongPeriodError } from "./snapshot.ts";

let server: ReplayServer;
const routes = periodRoutes(20792);
beforeAll(async () => {
  server = await startReplayServer(routes);
});
afterAll(() => server.close());

const mirror = () =>
  new Mirror([{ name: "replay", baseUrl: server.baseUrl }], { retry: { sleep: async () => undefined } });

describe("fetchSnapshot on replayed mainnet period 20792", () => {
  it("returns three byte-exact files whose hashes match the fixture manifest", async () => {
    const raw = await fetchSnapshot(mirror());
    expect(raw.period).toBe(20792);
    expect(raw.files.map((f) => f.name)).toEqual([
      "network-stake.json",
      "network-nodes-1.json",
      "network-nodes-2.json",
    ]);
    expect(raw.files[0]?.sha256).toBe("bc145255cae47613ddf50cc156bf6f683b6f84df2b5a2552b2786e059e1adaf6");
    for (const f of raw.files) expect(f.sha256).toBe(sha256Hex(f.text));
    expect(raw.snapshot.nodes).toHaveLength(31);
  });

  it("has a content address that ignores fetch time and source", async () => {
    const a = await fetchSnapshot(mirror());
    const b = await fetchSnapshot(mirror());
    expect(a.sha256).toBe(b.sha256);
    expect(a.sha256).toBe(snapshotDigest(a.files));
  });

  it("refuses a snapshot for a period other than the expected one", async () => {
    await expect(fetchSnapshot(mirror(), { expectedPeriod: 20793 })).rejects.toBeInstanceOf(WrongPeriodError);
  });

  it("survives transient errors mid-pagination", async () => {
    server.fail("/api/v1/network/nodes?limit=25&node.id=gt:35", { status: 503 });
    const raw = await fetchSnapshot(mirror());
    expect(raw.files).toHaveLength(3);
  });
});
