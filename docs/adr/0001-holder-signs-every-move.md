# ADR-0001: The holder signs every move; a direct wallet signature is the default

- **Status:** Accepted (build plan Section 3.1). Wallet support gated by V1 and V3; the optional
  scheduled path by V5.
- **Date:** 2026-12-05

## Context

Restaker must change an account's `staked_node_id` without holding the holder's key. Every mechanism
that lets the agent act alone either gives it custody (shared keys, `staked_account_id` → agent) or is
not available on mainnet (HIP-1195 hooks disabled, AI Agent Accounts in early access).

## Decision

- Default path: on click, the API builds a fresh `AccountUpdateTransaction` with only `accountId` and
  `stakedNodeId`, a holder-paid transaction ID and exactly one node account ID. The wallet signs and
  executes it (`hedera_signAndExecuteTransaction`). The agent records `move_executed` only after the
  mirror shows the new `staked_node_id` and SUCCESS.
- Bytes are built at click time, never stored: a signed transaction is valid for at most 180 s.
- No account memo, so Ledger shows the clean "Stake to: Node N" screen.
- Optional, non-Ledger, only if V5 passes: holder-signed `ScheduleCreate(CryptoUpdate)` with
  `wait_for_expiry`; the agent holds the admin key and may only **delete** an option, never create
  or change one.
- A wallet that fails V1 gets a guided manual path with mirror confirmation.

## Rejected

HIP-1195 hooks, shared ThresholdKey/KeyList keys, `staked_account_id` → agent, stored pre-signed
transactions, contract key + HIP-755, Hedera AI Agent Accounts. Reasons in Section 3.1.

## Consequences

- No custody and no discretion: every move is a fresh holder signature.
- The product depends on wallet behaviour that is still unverified (V1). The manual path keeps it
  usable for any wallet.
- Transactions cross package boundaries only as base64 bytes (see ADR-0007).
