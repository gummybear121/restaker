# ADR-0009: "Restaker" is a working name until the name checks are done

- **Status:** Open (build plan Section 3.9). On 2026-12-06 the owner kept "Restaker" as the working name
  (ADR-0014); the checks below still run before any asset is bought.
- **Date:** 2026-12-05

## Context

"REStake" is an established Cosmos auto-compounding product by ECO Stake, and "restaking" usually means
EigenLayer-style restaking. No trademark search has been done; this record makes no claim about
trademark status.

## Decision so far

- Keep "Restaker" in code: `restaker:` memo prefixes and `p: "restaker"` in HCS messages
  (`packages/core/src/ledger/messages.ts`).
- Before buying any asset (domain, handles), run trademark searches in the US, EU and Nigerian
  registers and check domains, X, GitHub, npm and app stores for "Restaker" and the candidates
  "NodeRoom", "Stake Rehome", "HBAR Node Doctor" and "Noderoute" (none checked yet).
- If the name changes, a new HCS protocol tag starts at `v: 1` and the old topic is closed with a final
  pointer message.

## Needs the owner

Run the checks and record the decision here.
