import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { periodRoutes, startReplayServer, type ReplayServer } from "../test/replay-server.ts";
import { accountPath, fetchAccount, STAKING_REWARD_ACCOUNT } from "./account.ts";
import { Mirror } from "./mirror/failover.ts";

let server: ReplayServer;
beforeAll(async () => {
  server = await startReplayServer(periodRoutes(20792));
});
afterAll(() => server.close());

const mirror = () => new Mirror([{ name: "replay", baseUrl: server.baseUrl }]);

describe("fetchAccount on replayed mainnet accounts", () => {
  it("reads 0.0.800 and hashes the body", async () => {
    const { account, file } = await fetchAccount(mirror(), STAKING_REWARD_ACCOUNT);
    expect(account.balance.balance).toBe(11897838961357329n);
    expect(file.name).toBe("account-0.0.800.json");
    expect(file.sha256).toMatch(/^[0-9a-f]{64}$/);
  });

  it("reads a holder on a removed node", async () => {
    const { account } = await fetchAccount(mirror(), "0.0.10223690");
    expect(account.staked_node_id).toBe(27);
  });

  it("rejects aliases and malformed IDs before any request", () => {
    expect(() => accountPath("0x0000000000000000000000000000000000000320")).toThrow(/0\.0\.x/);
    expect(() => accountPath("800")).toThrow();
  });
});
