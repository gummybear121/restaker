# ADR-0008: The holder decides, the rule is public, and fees wait for counsel

- **Status:** Accepted (build plan Section 3.8). Fees switch on only after written legal opinions
  (Phase 4 gate). Nothing here is legal advice.
- **Date:** 2026-12-05

## Decision

- **Non-custodial.** The holder signs every stake change and the allowance (ADR-0001).
- **No discretion.** The allocation rule is published, versioned (`algo` tag in every HCS decision) and
  deterministic. The holder sees the recommended node and the other eligible nodes and may pick any.
- **Free general notice by default.** The node-health page and the account checker give the same
  information to everyone.
- **Disclosures and consent before any paid service** (Nigeria Rule 4(7) as the global baseline):
  non-custodial, not investment advice, rates set by the protocol and can fall, fee basis and
  counterfactual, how to revoke the allowance, no guarantee, excluded jurisdictions.
- **Geo-restrictions until counsel opines.** Nigeria: no paid tier and no personalised
  recommendations. EU: no paid tier. US: paid tier off until a US opinion.
- **No unsolicited on-chain marketing** (no 0-value memo transfers to prospects).

## In this repo

The `check` command ends every report with "This is general information from public network data, not
investment advice." The `consents` table (packages/db) stores terms version, disclosure hash, declared
residency, IP country and the signed challenge.

## Needs the owner

Engage counsel for the US, the EU and Nigeria and send the Section 9 questions. This is on the critical
path.
