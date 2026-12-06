/**
 * The builder-funded testnet account, read from env exactly as the `v11` command does:
 * TESTNET_FUNDER_ID (0.0.x) and TESTNET_FUNDER_KEY (DER, a testnet portal key that holds no value).
 * This is the only key these scripts accept from env, and nothing here writes a key to disk.
 */
import { createHash } from "node:crypto";
import { PrivateKey, type PublicKey } from "@hiero-ledger/sdk";

export interface Funder {
  accountId: string;
  /** Absent in a dry run without TESTNET_FUNDER_KEY: transactions are built but not signed. */
  key: PrivateKey | undefined;
  publicKey: PublicKey;
  /** True when publicKey is a stand-in (dry run without a key): bodies that embed it are previews. */
  placeholder: boolean;
}

export class EnvError extends Error {
  override name = "EnvError";
}

export function funderFromEnv(env: NodeJS.ProcessEnv, needKey: boolean): Funder {
  const accountId = env["TESTNET_FUNDER_ID"];
  const der = env["TESTNET_FUNDER_KEY"];
  if (!accountId || !/^0\.0\.\d+$/.test(accountId)) {
    throw new EnvError("set TESTNET_FUNDER_ID to the testnet funder account (0.0.x)");
  }
  if (!der) {
    if (needKey) throw new EnvError("--execute needs TESTNET_FUNDER_KEY (DER, testnet only)");
    return {
      accountId,
      key: undefined,
      publicKey: PrivateKey.generateED25519().publicKey,
      placeholder: true,
    };
  }
  let key: PrivateKey;
  try {
    key = PrivateKey.fromStringDer(der);
  } catch {
    throw new EnvError("TESTNET_FUNDER_KEY is not a DER-encoded private key (the portal's DER string)");
  }
  return { accountId, key, publicKey: key.publicKey, placeholder: false };
}

/**
 * A second Ed25519 key derived from the funder key: sha256(label ‖ funder raw key). Deterministic, so a
 * resumed run can sign for an account it created earlier without ever storing a key.
 */
export function derivedKey(funderKey: PrivateKey, label: string): PrivateKey {
  const seed = createHash("sha256").update(label, "utf8").update(funderKey.toBytesRaw()).digest();
  return PrivateKey.fromBytesED25519(seed);
}
