# ADR-0005: The LLM explains. It never computes or moves money

- **Status:** Accepted (build plan Section 3.5). Rhizo pricing gated by V17.
- **Date:** 2026-12-05

## Decision

- Every number is deterministic code: rates, allocation, fees and P&L.
- The LLM has three jobs: explain each proposal in plain language; answer holder questions grounded on
  that holder's decision JSON; triage off-chain node or Council announcements into a **suggested**
  "leaving" flag that a human confirms.
- Outputs are zod-validated JSON. LLM output never feeds transaction parameters.
- Inference: Rhizo over x402 on Hedera mainnet, paid in HBAR from the agent account and logged to HCS;
  fallback the Anthropic API (`claude-haiku-5-5`, off-chain cost); then template text. Hard cap $2 a
  day, checked before each payment.

## Consequences

- A wrong or manipulated model output can at worst produce a wrong explanation, never a wrong move or
  fee.
- Rhizo is a single third-party operator with thin x402 volume; the fallbacks keep the product working
  without it.
