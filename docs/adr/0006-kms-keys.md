# ADR-0006: Keys in AWS KMS, Ed25519 by default, with the correct ECDSA recipe as the alternative

- **Status:** Accepted (build plan Section 3.6). **No mainnet account is created until V11 passes.**
- **Date:** 2026-12-05

## Decision

- Agent account key: `KeyList` threshold 1-of-2 {KMS operator key, offline recovery key}, so the
  operator key can be rotated without losing the account ID.
- Operator key: KMS `ECC_NIST_EDWARDS25519`, `ED25519_SHA_512`, `MessageType: RAW`.
- A separate KMS key submits to the HCS ledger topic. The topic has no admin key.
- IAM allows only `kms:Sign` and `kms:GetPublicKey` on the two key ARNs. CloudTrail logs every signature.
- Wiring: `Client.setOperatorWith(accountId, publicKey, signer)` and `Transaction.signWith()`.
- ECDSA alternative: keccak256 locally → KMS `DIGEST` + `ECDSA_SHA_256` → DER-decode → low-s → 64-byte
  r‖s. **Do not copy Hedera's AWS KMS tutorial** (RAW + SHA-256, DER returned unchanged): from the SDK
  source it cannot verify. V11 runs it as the negative control.

## Consequences

- No private key on disk or in environment variables, ever. If every KMS recipe fails V11, Phase 1
  stops rather than use a plaintext key.
- The recovery key is generated offline and stored in two physically separate places.

## Needs the owner

An AWS account, a KMS cost quote, and the offline recovery key ceremony.
