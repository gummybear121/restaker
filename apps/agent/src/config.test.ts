import { PrivateKey } from "@hiero-ledger/sdk";
import { describe, expect, it } from "vitest";
import { ConfigError, findWorkspaceRoot, loadConfig } from "./config.ts";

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
  describe("plain private keys (testnet only)", () => {
    const key = PrivateKey.generateED25519();
    const der = key.toStringDer();
    const raw = key.toStringRaw();
    const thrown = (env: NodeJS.ProcessEnv): unknown => {
      try {
        loadConfig(env, "/repo");
      } catch (e) {
        return e;
      }
      return undefined;
    };

    for (const name of ["AGENT_OPERATOR_PRIVATE_KEY", "AGENT_LEDGER_PRIVATE_KEY"]) {
      it(`refuses ${name} on mainnet, explicit or by default, without echoing it`, () => {
        for (const env of [{ [name]: der }, { [name]: der, LEDGER_NETWORK: "mainnet" }]) {
          const e = thrown(env);
          expect(e).toBeInstanceOf(ConfigError);
          const message = e instanceof Error ? `${e.message}\n${e.stack ?? ""}` : "";
          expect(message).toContain(name);
          expect(message).toContain("plain private keys are testnet only; use KMS on mainnet");
          expect(message).not.toContain(der);
          expect(message).not.toContain(raw);
        }
      });
    }

    it("loads them on testnet as signers, and the config never serialises the key", () => {
      const ecdsa = PrivateKey.generateECDSA();
      const c = loadConfig(
        {
          LEDGER_NETWORK: "testnet",
          AGENT_OPERATOR_PRIVATE_KEY: der,
          AGENT_LEDGER_PRIVATE_KEY: ecdsa.toStringDer(),
        },
        "/repo",
      );
      expect(c.ledger.localOperatorKey?.publicKey).toBe(key.publicKey.toStringDer());
      expect(c.ledger.localLedgerKey?.kind).toBe("ecdsa-secp256k1");
      const json = JSON.stringify(c);
      for (const secret of [der, raw, ecdsa.toStringDer(), ecdsa.toStringRaw()])
        expect(json).not.toContain(secret);
    });

    it("a malformed key fails on testnet with the variable's name, not its value", () => {
      const bad = `${der.slice(0, 20)}not-hex${raw}`;
      const e = thrown({ LEDGER_NETWORK: "testnet", AGENT_LEDGER_PRIVATE_KEY: bad });
      const message = e instanceof Error ? `${e.message}\n${e.stack ?? ""}` : "";
      expect(message).toContain("AGENT_LEDGER_PRIVATE_KEY");
      expect(message).not.toContain(raw);
      expect(message).not.toContain(bad);
    });

    it("leaves both unset by default", () => {
      const c = loadConfig({}, "/repo");
      expect(c.ledger.localOperatorKey).toBeUndefined();
      expect(c.ledger.localLedgerKey).toBeUndefined();
    });
  });
});
