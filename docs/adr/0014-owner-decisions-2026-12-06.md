# ADR-0014: Owner decisions of 2026-12-06

- **Status:** Accepted (the owner replied "yes to all" to the five recommendations below).
- **Date:** 2026-12-06

## Decisions

1. **Hashed holders stay an option.** A holder may opt in to appear on the public ledger as a salted hash
   (`h:` + 32 hex, `ledgerHolder` in `packages/core`) instead of their account ID. The holder is told plainly
   that this is **not full anonymity**: amounts, timing and on-chain transactions can still link a hash to an
   account. The onboarding copy (apps/web) must say so before the holder opts in.
2. **The V16 identity profile is written by our own KMS-signed tool**, with no plaintext private key on disk
   or in an env var. The Kiloscribe inscription path (`HCS11Client.inscribeProfile`) needs a plaintext key or a
   WalletConnect signer, so it is not used. Waits on AWS KMS (V11).
3. **Go for the full account crawl** (`crawl-accounts --all`): about 1,057 pages of 100 at ≤ 10 requests a
   second on the public mirror. The first run started on 2026-12-06.
4. **Go for the 365-day rate back-fill** (ADR-0013), at ≤ 10 requests a second, with oracle accounts chosen
   from the stored crawl.
5. **"Restaker" stays the working name.** The name checks of ADR-0009 still run before any domain, handle or
   other asset is bought.

## Consequence the owner should know

The back-fill rebuilds node **rates** only. The public mirror ignores `timestamp` on `/network/stake` and
`/network/nodes` (checked again on 2026-12-06), so past node snapshots (node list and rewarded stake per day)
cannot be rebuilt from it. wf-v1's history filters ("new" node and stake "swing", ADR-0003) need 14 days of
those snapshots and fail closed without them. So the back-fill does **not** move the first proposals earlier:
they still start once the own archive holds 14 days (about 2026-12-19), unless Hgraph exposes `node_stake`
(V13 a, needs an Hgraph key) and the snapshots can be rebuilt from it.

Not decided here: ADR-0012 (minimum-gain rule and 0.0.8) stays open.
