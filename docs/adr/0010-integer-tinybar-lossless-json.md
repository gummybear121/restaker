# ADR-0010: Integer tinybar everywhere, and lossless JSON parsing of mirror data

- **Status:** Accepted (found while building Phase 1).
- **Date:** 2026-12-05

## Context

Fees and golden tests must match the network to the tinybar. Real mirror values on period 20792
already exceed `Number.MAX_SAFE_INTEGER` (2^53 ≈ 9.007e15): `unreserved_staking_reward_balance`
9,791,158,348,215,106; the 0.0.800 balance 11,897,838,961,357,329; `max_stake_rewarded`
650,000,000,000,000,000. `JSON.parse` silently rounds them.

## Decision

- Every amount is integer tinybar in `bigint`. Rates are tinybar per whole HBAR per day. No floats.
- Mirror JSON is parsed with `parseMirrorJson` (`packages/core/src/mirror/json.ts`): the
  `JSON.parse` reviver reads each integer literal's source text (`context.source`, Node ≥ 22) and
  returns a `bigint`.
- Network decimal arithmetic (HIP-782, `MathContext(8, DOWN)`) is reproduced with an exact decimal type
  (`decimal.ts`) and checked against an independent Python `decimal` oracle
  (`docs/verification/oracles/hip782_rate.py`).
- ESLint bans `Math.round` and `parseFloat`. Postgres stores amounts as `NUMERIC(30,0)`; a test fails
  on any float column. HCS messages carry amounts as integer strings.

## Consequences

Node ≥ 22.12 is required (`engines`, `.nvmrc`). `bigint` does not serialise with `JSON.stringify`;
`stringifyMirrorJson` and the ledger encoder handle it explicitly.
