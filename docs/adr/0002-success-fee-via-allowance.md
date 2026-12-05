# ADR-0002: Success fee of 15% of extra reward for 12 months, collected through a capped allowance

- **Status:** Accepted (build plan Section 3.2). Collection gated by V4 (allowance) and V7 (payout
  trigger); fees switch on only after the Phase 4 legal gate (ADR-0008).
- **Date:** 2026-12-05

## Context

Most holders need to move once. A subscription is hard to justify, and a finder fee charges before any
extra reward exists. The counterfactual must be checkable by the holder from public data.

## Decision

- Fee = 15% of **extra** reward, assessed monthly, for 12 months after the move.
- Extra reward = Σ over rewarded periods p of `stake_p × (rate_new_p − rate_old_p)`, whole HBAR at the
  start of p, **published** `reward_rate_start` from Restaker's own archive; `rate_old = 0` for a
  removed node. The first assessment nets the forfeited switch day. The basis never goes negative,
  and the fee rounds down in the holder's favour.
- Monthly order: trigger payout → publish `fee_assessed` → pre-check allowance and balance → pull with
  `addApprovedHbarTransfer`, never more than assessed → publish `fee_collected`.
- HIP-336 allowance sized to at most the projected 12-month fee, shown before signing. An in-code
  spend limit caps pulls per holder per 30 days, because allowances do not expire.
- Ledger holders (cannot sign CryptoApproveAllowance) get a voluntary monthly invoice.
- Paid tier only when the projected 12-month fee is at least $5; below that, the free tier.

## Rejected

Subscription; one-time finder fee; pay-on-move inside an atomic batch.

## Consequences

- If the gap closes (for example the 0.0.23 cluster leaves), the fee falls to 0 by itself.
- Revenue is mostly one-off per cohort (Section 7.5).

## In this repo

`packages/core/src/fee.ts` (`assessFee`): 1M HBAR off a removed node for 30 days at R = 4967 →
223.515 HBAR, matching Section 7.4. The `fee_assessed` and `fee_collected` messages are in
`packages/core/src/ledger/messages.ts`.
