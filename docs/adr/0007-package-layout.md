# ADR-0007: Separate packages because the SDK versions conflict

- **Status:** Accepted (build plan Section 3.7). Install and build compatibility gated by V12.
- **Date:** 2026-12-05

## Context

`@hashgraph/hedera-wallet-connect` 2.1.3 pins `@hiero-ledger/sdk` to exactly 2.79.0 and needs AppKit
1.8.x, while Agent Kit and `@x402/hedera` need SDK 2.90.1. `standards-sdk` still brings the legacy
`@hashgraph/sdk` and zod 3.

## Decision

| Package           | Purpose                                                     | Key pins                          |
| ----------------- | ----------------------------------------------------------- | --------------------------------- |
| `apps/web`        | Next.js UI and WalletConnect                                | SDK **2.79.0**, AppKit **1.8.24** |
| `apps/api`        | Fastify HTTP API                                            | fastify 5.12.8, SDK 2.90.1        |
| `apps/agent`      | Worker: snapshot, compute, ledger, fees, x402               | pg-boss 12.41.0, SDK 2.90.1       |
| `packages/core`   | Pure functions and schemas; no SDK, no I/O                  | zod 4.6.7                         |
| `packages/hedera` | Mirror client, transaction builders, KMS signer, HCS writer | SDK 2.90.1                        |
| `packages/db`     | Schema and migrations                                       | drizzle-orm 0.45.4                |
| `tools/identity`  | One-off HCS-11 / HCS-14 / HOL registration                  | standards-sdk 0.1.192             |

Rules: transactions cross package boundaries only as base64 bytes, never as objects; every version is
exact and CI enforces the pins; Agent Kit is optional (its `update_account_tool` cannot set
`stakedNodeId`).

## In this repo

- Built so far: `packages/core`, `packages/hedera` (mirror side only, no SDK yet), `packages/db`,
  `apps/agent`.
- `tools/check-pins` fails CI on any non-exact version or a broken plan pin; `pnpm check` runs it first.
- TypeScript is pinned at 6.0.3 because typescript-eslint 8.74 supports `< 6.1`.
