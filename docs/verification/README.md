# Verification evidence (Phase 1)

One file per gating test from the build plan (Section 5, Phase 1). Exit criterion 1: each has a recorded
result, transaction IDs and a chosen design (the pass design or its fallback).

| ID            | Topic                                         | Status                                                                  |
| ------------- | --------------------------------------------- | ----------------------------------------------------------------------- |
| [V1](V1.md)   | Wallets sign a dApp-sent staking CryptoUpdate | NOT RUN                                                                 |
| [V2](V2.md)   | Agent-as-payer and the extra-signature fee    | NOT RUN                                                                 |
| [V3](V3.md)   | HashPack routes CryptoUpdate to Ledger        | NOT RUN                                                                 |
| [V4](V4.md)   | Allowance approval and the agent's pull       | NOT RUN                                                                 |
| [V5](V5.md)   | Scheduled-move "options" pattern              | NOT RUN                                                                 |
| [V6](V6.md)   | Atomic batch for onboarding                   | NOT RUN                                                                 |
| [V7](V7.md)   | Third-party 0-value payout trigger            | NOT RUN                                                                 |
| [V8](V8.md)   | Does the switch day pay on the old node?      | NOT RUN                                                                 |
| [V9](V9.md)   | Mainnet overrides in file 0.0.121             | NOT RUN (tooling ready; needs the funded mainnet agent account)         |
| [V10](V10.md) | Does removed-node stake count in T?           | PARTIAL: day 1 of 3 (20792) says removed stake counts                   |
| [V11](V11.md) | KMS signatures accepted by Hedera             | NOT RUN                                                                 |
| [V12](V12.md) | SDK version conflicts                         | PARTIAL (builds pass; wallet run waits for Reown project ID)            |
| [V13](V13.md) | Data provider capabilities and limits         | PARTIAL ((b) no 429 up to 49 RPS; (c) confirmed; (a) needs Hgraph key)  |
| [V14](V14.md) | Local network with fast staking periods       | BLOCKED on this host (Docker 3.8 GiB); fallback adopted, known gap      |
| [V16](V16.md) | HOL registry, HCS-11 profile, HCS-14 UAID     | NOT RUN (offline builders and render tool ready; needs the V11 account) |
| [M1](M1.md)   | 0.0.800 reserve drain and inflow (7 days)     | 2 of 7 (recovered from mirror balance snapshots)                        |

`oracles/` holds independent re-implementations used to cross-check `packages/core` (for example
`hip782_rate.py`, Python `decimal` with the network's rounding).
