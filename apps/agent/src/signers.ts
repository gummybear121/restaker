import { PrivateKey } from "@hiero-ledger/sdk";
import type { KmsKeyKind, KmsLike, LedgerSigner } from "@restaker/hedera";
import { awsKms, kmsSigner } from "@restaker/hedera";
import type { AgentConfig } from "./config.ts";

/**
 * The agent's two signers: the operator key (pays and signs the agent's own transactions) and the ledger
 * key (the HCS ledger topic's submit key).
 *
 *  - KMS when its key ID is set (build plan Section 3.6): the private key never leaves AWS KMS.
 *  - Otherwise, on testnet only, a plain Hedera private key from the environment (AGENT_OPERATOR_PRIVATE_KEY,
 *    AGENT_LEDGER_PRIVATE_KEY), for running the agent without an AWS account. loadConfig refuses these on
 *    mainnet, so mainnet always signs through KMS.
 *
 * Local keys are parsed once, in loadConfig, into a signer whose private key sits only in a closure: the
 * object serialises to its kind and public key, and no error message here carries key material.
 */

export type SignerRole = "operator" | "ledger";
export type SignerSource = "kms" | "env";

/** A LedgerSigner with its key type; what both KMS and local keys produce. */
export type KindedSigner = LedgerSigner & { kind: KmsKeyKind };

/** A signer with where its key lives, for logs and health. */
export type AgentSigner = KindedSigner & { source: SignerSource };

export const PRIVATE_KEY_ENV: Record<SignerRole, string> = {
  operator: "AGENT_OPERATOR_PRIVATE_KEY",
  ledger: "AGENT_LEDGER_PRIVATE_KEY",
};
export const KMS_KEY_ENV: Record<SignerRole, string> = {
  operator: "KMS_OPERATOR_KEY_ID",
  ledger: "KMS_LEDGER_KEY_ID",
};

export class LocalKeyError extends Error {
  override name = "LocalKeyError";
}

/**
 * A signer over an in-memory SDK key. The SDK signs Ed25519 over the body bytes and ECDSA secp256k1 over
 * keccak256(body), 64-byte r‖s, which is what Hedera verifies (the same recipe kms-signer builds by hand).
 */
export function localSigner(key: PrivateKey): KindedSigner {
  return {
    kind: key.type === "ED25519" ? "ed25519" : "ecdsa-secp256k1",
    publicKey: key.publicKey.toStringDer(),
    sign: async (body) => key.sign(body),
  };
}

/**
 * Parses a Hedera private key from the environment: DER hex (what portal.hedera.com shows for both key
 * types), or 0x-prefixed raw hex for ECDSA secp256k1. Bare raw hex is refused because it could be either
 * type. Errors name the variable, never the value (the SDK's own parse errors echo the input).
 */
export function parseLocalKey(name: string, value: string): KindedSigner {
  const v = value.trim();
  let key: PrivateKey;
  if (/^0x[0-9a-fA-F]{64}$/.test(v)) {
    key = parseOrThrow(name, () => PrivateKey.fromStringECDSA(v.slice(2)));
  } else if (/^[0-9a-fA-F]{64}$/.test(v)) {
    throw new LocalKeyError(
      `${name} is raw hex, which could be Ed25519 or ECDSA: use the DER form (as portal.hedera.com shows it), ` +
        "or prefix an ECDSA key with 0x",
    );
  } else if (/^30[0-9a-fA-F]+$/.test(v)) {
    key = parseOrThrow(name, () => PrivateKey.fromStringDer(v));
  } else {
    throw new LocalKeyError(`${name} is not a DER hex or 0x-hex Hedera private key`);
  }
  return localSigner(key);
}

function parseOrThrow(name: string, parse: () => PrivateKey): PrivateKey {
  try {
    return parse();
  } catch {
    throw new LocalKeyError(`${name} could not be parsed as a Hedera private key`);
  }
}

/** Where the role's key lives, or undefined when it has none: KMS wins over a local key. */
export function signerSource(config: AgentConfig, role: SignerRole): SignerSource | undefined {
  const { kmsKeyId, kmsOperatorKeyId, localLedgerKey, localOperatorKey } = config.ledger;
  if (role === "operator") return kmsOperatorKeyId ? "kms" : localOperatorKey ? "env" : undefined;
  return kmsKeyId ? "kms" : localLedgerKey ? "env" : undefined;
}

/**
 * The role's signer as a factory, or undefined when neither a KMS key ID nor (testnet) a local key is set.
 * A KMS signer is built on each call (it reads the public key from KMS, as the commands always have);
 * the KMS client is made on first use, so local keys never touch AWS.
 */
export function signerFor(
  config: AgentConfig,
  role: SignerRole,
  kmsClient: (region: string) => KmsLike = awsKms,
): (() => Promise<AgentSigner>) | undefined {
  const { ledger } = config;
  const kmsKeyId = role === "operator" ? ledger.kmsOperatorKeyId : ledger.kmsKeyId;
  if (kmsKeyId) {
    let kms: KmsLike | undefined;
    return async () => ({
      ...(await kmsSigner((kms ??= kmsClient(ledger.awsRegion)), kmsKeyId)),
      source: "kms",
    });
  }
  const local = role === "operator" ? ledger.localOperatorKey : ledger.localLedgerKey;
  if (!local) return undefined;
  const signer: AgentSigner = { ...local, source: "env" };
  return async () => signer;
}

export const operatorSigner = (config: AgentConfig, kmsClient?: (region: string) => KmsLike) =>
  signerFor(config, "operator", kmsClient);
export const ledgerSigner = (config: AgentConfig, kmsClient?: (region: string) => KmsLike) =>
  signerFor(config, "ledger", kmsClient);

/** "KMS_OPERATOR_KEY_ID (or AGENT_OPERATOR_PRIVATE_KEY on testnet)", for command preconditions. */
export const signerRequirement = (role: SignerRole) =>
  `${KMS_KEY_ENV[role]} (or ${PRIVATE_KEY_ENV[role]} on testnet)`;

/**
 * What the health "kms" check needs: the KMS key IDs to probe, and the roles that sign with a testnet
 * env key instead (named in the check's detail, never probed).
 */
export function healthSigners(config: AgentConfig): { kmsKeyIds: string[]; localSigners: string[] } {
  const kmsKeyIds: string[] = [];
  const localSigners: string[] = [];
  for (const role of ["operator", "ledger"] as const) {
    const kmsKeyId = role === "operator" ? config.ledger.kmsOperatorKeyId : config.ledger.kmsKeyId;
    const local = role === "operator" ? config.ledger.localOperatorKey : config.ledger.localLedgerKey;
    if (kmsKeyId) kmsKeyIds.push(kmsKeyId);
    else if (local)
      localSigners.push(`${role}: ${PRIVATE_KEY_ENV[role]} (${local.kind}, ${config.ledger.network} only)`);
  }
  return { kmsKeyIds, localSigners };
}
