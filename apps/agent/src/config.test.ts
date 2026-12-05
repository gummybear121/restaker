import { describe, expect, it } from "vitest";
import { findWorkspaceRoot, loadConfig } from "./config.ts";

describe("loadConfig", () => {
  it("defaults to the public mainnet mirror and a repo-local archive", () => {
    const c = loadConfig({}, "/repo");
    expect(c.archiveDir).toBe("/repo/data/archive");
    expect(c.mirrorSources.map((s) => s.name)).toEqual(["public-mainnet"]);
  });

  it("puts listed sources first and keeps the public mirror as fallback", () => {
    const c = loadConfig(
      {
        MIRROR_SOURCES: JSON.stringify([
          { name: "hgraph", baseUrl: "https://example.invalid/mirror", headers: { "x-api-key": "k" } },
        ]),
      },
      "/repo",
    );
    expect(c.mirrorSources.map((s) => s.name)).toEqual(["hgraph", "public-mainnet"]);
    expect(c.mirrorSources[0]?.headers).toEqual({ "x-api-key": "k" });
  });

  it("resolves the archive against the workspace root when run from a package directory", () => {
    const root = findWorkspaceRoot(import.meta.dirname);
    expect(loadConfig({}, import.meta.dirname).archiveDir).toBe(`${root}/data/archive`);
    expect(root.endsWith("apps/agent")).toBe(false);
  });

  it("keeps absolute archive paths as given", () => {
    expect(loadConfig({ RESTAKER_ARCHIVE_DIR: "/var/restaker" }, "/repo").archiveDir).toBe("/var/restaker");
  });

  it("rejects a malformed source list", () => {
    expect(() => loadConfig({ MIRROR_SOURCES: '[{"name":"x","baseUrl":"not a url"}]' })).toThrow();
  });
});
