# ADR-0004: Paid mirror primary, public mirror fallback, and Restaker's own daily archive

- **Status:** Accepted (build plan Section 3.4). Hgraph capabilities gated by V13.
- **Date:** 2026-12-05

## Context

The public mirror REST API has no node history, no SLA, and 50 RPS per IP. Rates, fees and golden
tests all need an exact, durable record of each period's node state.

## Decision

- Sources in order: Hgraph Developer ($50/month), then the public mirror; optionally Validation Cloud.
  Fail over on 5xx, 429 or staleness.
- New-period signal: from 00:00:20 UTC poll for the NODESTAKEUPDATE transaction every 5 s, then fetch
  every page of `/network/nodes` and `/network/stake`, assert `staking_period.from == midnight`, alert
  if nothing by 00:05. Never serve a recommendation from a snapshot that is not today's.
- Archive each period's raw JSON content-addressed by SHA-256, in Postgres and object storage, with the
  digest anchored on HCS. It is the golden-test corpus and the fee-basis evidence.
- Weekly serial crawl of accounts ≥ 10k HBAR with backoff, never with `balance=false`.

## Consequences

- Paid data is billed off-chain, so it is logged to HCS as a `cost` entry with an invoice hash.
- A self-hosted mirror is deferred (Phase 4+).

## In this repo

- `packages/hedera`: `Mirror` with ordered sources, jittered backoff that respects `Retry-After`,
  pagination pinned to one source, `waitForPeriod` and `fetchSnapshot` (refetches once if the reads
  straddle a period boundary).
- `apps/agent`: write-once `FileArchive` (atomic per period, conflicts kept aside), `snapshot`,
  `verify`, `report` and `daemon` commands. The daemon has archived period 20792 (digest
  `13fbcd69…6b06`). Postgres and S3 storage come with `packages/db` and the deployment work; the files
  are the source of truth until then.
- Mirror amounts exceed 2^53, so JSON is parsed losslessly (ADR-0010).
