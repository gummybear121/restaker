# Product

<!-- impeccable:product-schema 1 -->

> Written during an unattended redesign run: no question channel reached the owner, so every fact
> below is inferred from the repository (README.md, buildplan.md, apps/web source) and the owner's
> brief ("make it look clean, modern and elegant"). Confirm or correct with `/impeccable init`.

## Platform

web

## Users

Hedera HBAR holders who stake natively (HashPack, Kabila and similar wallets), from individuals with a
few thousand HBAR to large holders with millions. They arrive with one question: is my stake earning
the full rate? Most have never been told their node was removed or is over its cap. (inferred)

## Product Purpose

Restaker is a non-custodial agent for Hedera native staking. It snapshots the network daily, finds
stakes earning less than the full rate (removed node, node over its 450M HBAR cap, rewards close to the
365-day expiry), proposes a node with room, and lets the holder sign the move in their own wallet.
Success: a holder pastes an account ID, understands in seconds what they are losing, and changes node.

## Positioning

The only checker whose every number is reproducible: one public, versioned, deterministic rule
(wf-v1), the same snapshot giving the same answer for everyone, and every decision, fee and cost
published to a public Hedera Consensus Service topic that anyone can replay in the browser.

## Operating Context

- Checker (`/`, `/check`): paste an account ID, see stake, rate now vs the full rate, missed reward,
  switch-day cost, break-even, and nodes with room.
- Node health (`/#nodes`): every live mainnet node with rate, rewarded stake, fill and room.
- Onboarding (`/onboarding`): check, consent (disclosures, residence, Ledger question), move.
- Move (`/move`): API-prepared transaction rebuilt in the browser, signed in the holder's wallet.
- Dashboard (`/dashboard`): wallet-signed sign-in, alerts, proposal, moves, fees, allowance.
- Ledger replay (`/ledger`), Method (`/method`), FAQ (`/faq`).

## Capabilities and Constraints

- Restaker never holds keys or HBAR; every change is signed by the holder.
- Money is bigint end to end; no rounding helpers on money.
- Mainnet fees are off; the paid tier is not available yet. The move page signs on testnet in this
  build.
- Every displayed number must equal the engine's output (golden UI tests).
- CSP: fonts only from 'self' (and the wallet SDK's font host); no external images or font CDNs.

## Brand Commitments

- Name: Restaker. Plain, exact, unhyped voice: short declarative sentences, figures stated with their
  units, "It is not investment advice." where advice could be inferred.
- Logo: an apricot disc with a black four-point spark, then RESTAKER in heavy caps (inline SVG in site-nav.tsx).

## Evidence on Hand

- Live mainnet snapshot data via the API (node table, per-account checks).
- README figures from a full mainnet scan on 2026-12-06 (not shown in the app today).
- No testimonials, customers or press: none may be invented.

## Product Principles

1. Truth before persuasion: a number shown is a number the engine produced.
2. The holder stays in control: Restaker proposes, the holder signs.
3. Everything checkable: rule, snapshot and ledger are public.
4. Calm about money: state losses plainly, never alarm or gamify.

## Accessibility & Inclusion

WCAG 2.1 AA: skip link, landmarks, table captions and header scope, live regions for errors and
status, visible focus, text contrast at least 4.5:1 and UI borders 3:1 in both light and dark schemes.
