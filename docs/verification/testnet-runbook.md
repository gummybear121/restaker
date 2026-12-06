# Testnet runbook: V2(b), V7 and V8

These three tests need no wallet: a builder-funded **testnet** account signs everything. They need calendar days,
so start them the day the account exists. Every command is a dry run unless `--execute` is added, and each stage
can be re-run safely: a transaction is recorded before it is sent and never sent twice.

## Before you start

1. Create a testnet account at the Hedera portal (portal.hedera.com) and fund it from the faucet. About 160 HBAR
   covers all three tests (V7 ≈ 45, V8 ≈ 110, V2 ≈ 2).
2. In the shell you run the tests from (not in any file):
   ```sh
   export TESTNET_FUNDER_ID=0.0.x
   export TESTNET_FUNDER_KEY=<DER private key from the portal>   # testnet only, never a mainnet key
   ```
3. Run every command from the workspace root. `T=apps/agent/node_modules/.bin/tsx; V=apps/agent/src/verification`.
   State files go to `~/.restaker/verification/`. Evidence goes where `--out` says; keep it with the test's `.md`.

Exit codes: 0 done or pass, 1 the pass rule failed, 2 error, 64 usage or env, 65 an earlier stage is missing,
75 too early (the message says when to run again).

## Schedule (day 0 = the day the account exists)

| When (UTC)                | Command                                                                 | Test |
| ------------------------- | ----------------------------------------------------------------------- | ---- |
| Day 0, any time           | `$T $V/v2.ts run --execute --out docs/verification/v2b-evidence.json`   | V2   |
| Day 0, any time           | `$T $V/v7.ts setup --execute --out docs/verification/v7-setup.json`     | V7   |
| Day 0, any time           | `$T $V/v8.ts setup --execute --out docs/verification/v8-setup.json`     | V8   |
| Day 2, after 00:05        | `$T $V/v7.ts trigger --execute --out docs/verification/v7-trigger.json` | V7   |
| Day 2, 11:00–13:00        | `$T $V/v8.ts move --execute --out docs/verification/v8-move.json`       | V8   |
| Day 3, after 00:05        | `$T $V/v7.ts evaluate --out docs/verification/v7-evidence.json`         | V7   |
| Days 3, 4, 5, after 00:05 | `$T $V/v8.ts trigger --execute --out docs/verification/v8-t<N>.json`    | V8   |
| Day 5, after the trigger  | `$T $V/v8.ts evaluate --out docs/verification/v8-evidence.json`         | V8   |

If a V8 trigger day is missed, run `$T $V/v8.ts observe --execute` that day so the node rates are kept, and
trigger the next day. V8's move must be on day 2 (s + 2) for the full check of the move's own payout.

## What each result decides

- **V2(b):** the fee of one extra signature. Compare the recorded difference with the signature extra in
  `simpleFeesSchedules.json`: about 1× means no network multiplier on signature extras, about 10× means it applies.
  The wallet half of V2 (agent as payer over WalletConnect) needs the Reown project ID and is not covered here.
- **V7:** which payout trigger works without the holder: `[{X,0},{Y,0}]`, `[{X,0}]`, or the 1-tinybar transfer. The
  payout keeper uses the cheapest one that paid.
- **V8:** whether day D pays nothing (the code reading, pass) or pays on the old node (then set `forfeitDays` to 0
  and publish an `algo` message).
