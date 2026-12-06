# Incident runbooks (build plan Phase 4 task D)

One section per incident in the plan's Phase 4 D table. Each section says how the incident shows up, the first
actions as commands that exist in this repo, and what is not built yet. When a step needs a tool that does not
exist yet, the section says so instead of inventing one.

## Conventions

Run everything from the repo root. `agent` below is short for the agent CLI:

```sh
alias agent='pnpm --filter @restaker/agent agent'
export RESTAKER_ARCHIVE_DIR=~/.restaker/archive   # the live archive; the default is data/archive in the repo
```

`agent health` is read-only. It exits 1 when any check alerts and logs `ALERT: <check>` lines. launchd runs it
every 10 minutes once installed (`ops/launchd/com.restaker.health.plist`, log `~/.restaker/health.log`). The snapshot daemon
logs to `~/.restaker/daemon.log`.

| Health check      | What it means                                                                  | Runbook                                              |
| ----------------- | ------------------------------------------------------------------------------ | ---------------------------------------------------- |
| `period-captured` | Today's snapshot is not archived after 00:05 UTC                               | [Mirror outage](#mirror-outage)                      |
| `mirror-lag`      | The newest mirror transaction is older than 60 s                               | [Mirror outage](#mirror-outage)                      |
| `mirror-errors`   | Over 2% of mirror requests got a 5xx, or over 5% got a 429                     | [Mirror outage](#mirror-outage)                      |
| `formula-drift`   | Published R, or a node's published rate, is not what the engine computes       | [Formula drift](#formula-drift)                      |
| `node-events`     | A node was created, updated, or deleted, or is absent today                    | [Node removal](#node-removal)                        |
| `kms`             | A KMS key cannot be read                                                       | [Suspected key compromise](#key-compromise)          |
| `agent-balance`   | The agent account holds less than 50 HBAR                                      | Top up, then record it with `agent ledger-capital`   |
| `agent-runway`    | The agent balance covers less than 14 days of spend (7-day average of `costs`) | Top up, then record it with `agent ledger-capital`   |
| `outbox-backlog`  | More than 20 ledger messages are pending                                       | Run `agent ledger-write`; check `kms` and the mirror |

Not in `agent health` yet: the 0.0.800 reserve alert (the projection is `packages/core/src/reserve.ts`; the
separate `agent reserve-monitor` command is being wired into the CLI), the allowance alert and the LLM-cap alert.

**Kill switch (Phase 2 J, being built).** The plan's operator console has a global kill switch for proposals and
for fee pulls. The database side is being built (`controls` keys `proposals` and `fee_pulls`, `setControl` in
`packages/db/src/controls.ts`). There is no CLI or console command for it yet. Until there is, stop the job that
proposes or pulls (or do not start it) rather than flip a switch that does not exist.

---

## Mirror outage

**Shows up as:** `mirror-lag`, `mirror-errors` or `period-captured` alerts.

**Rule (plan Phase 4 D):** fail over. Snapshot values stay fixed for the day, so publish late rather than wrong.

1. See which source answers and how far behind it is:

   ```sh
   agent health
   curl -s "https://mainnet-public.mirrornode.hedera.com/api/v1/transactions?limit=1&order=desc"
   ```

   The `mirror-lag` detail names the source that answered (for example `public-mainnet`).

2. Fail over. The agent already tries sources in order (plan Section 3.4). To change the order, put the healthy
   source first in `MIRROR_SOURCES` (JSON, primary first; the public mirror is appended if not listed). Add it to
   the daemon plist's `EnvironmentVariables`, then restart the daemon:

   ```sh
   launchctl kickstart -k gui/$(id -u)/com.restaker.snapshot-daemon
   ```

3. If today's period was missed, capture it by hand as soon as a source works. The archive keeps the
   start-of-period values, so a late capture is still the right data:

   ```sh
   agent snapshot                 # today (UTC)
   agent verify                   # re-hash every period, list gaps
   agent report                   # R self-check and golden rates still pass
   ```

4. **Deadline: the next 00:00 UTC.** `/network/nodes` and `/network/stake` show only the latest snapshot (plan
   Section 2.1, "Mirror data limits"). After the next period starts, the missed day cannot be fetched again.
   Never hand-edit or back-fill archive files.

5. If a 429 rate caused it, check the request rate against the source's limit (`agent ramp`, V13).

---

## Formula drift

**Shows up as:** `formula-drift` alert, "freeze proposals and re-run V9".

**Rule (plan Phase 4 D):** kill switch on proposals. Re-read 0.0.121 (V9). Fix config. Publish an `algo` message.

1. Read the full self-check. It lists every archived period and every node of every consecutive pair:

   ```sh
   agent health
   agent report
   ```

   If the R line says "advisory: reserve below threshold", the 0.0.800 reserve is under 85M HBAR. The check is then
   approximate; read [0.0.800 crosses the threshold](#reserve-threshold) first.

2. Rule out the archive: `agent verify` must show no gaps and no hash problems. A wrong file would also fail this.

3. Kill switch on proposals (Phase 2 J, being built; see Conventions).

4. Re-read the network properties in file 0.0.121 (V9). Dry run first, then the paid query (signed by the KMS
   operator key):

   ```sh
   apps/agent/node_modules/.bin/tsx apps/agent/src/verification/v9.ts --out docs/verification/evidence/V9/<date>.json
   apps/agent/node_modules/.bin/tsx apps/agent/src/verification/v9.ts --out docs/verification/evidence/V9/<date>.json --execute
   ```

   It compares the file's staking values with the engine's (`DEFAULT_STAKING_CONFIG` in
   `packages/core/src/config.ts`) and stores them in `network_config`. Exit 1 means V9 did not pass: a value differs.

5. Fix the config to match the file. Re-run `agent report` until every line says OK.

6. Publish an `algo` message with the new parameters. The message type exists (`packages/core/src/ledger/messages.ts`);
   there is no CLI command to queue it yet. Once it is queued, send it with `agent ledger-write`.

7. Turn proposals back on only after `agent health` shows `formula-drift` ok.

---

## Node removal

**Shows up as:** `node-events` alert with "deleted or absent: [ids]".

**Rule (plan Phase 4 D):** alert affected clients at once. Pending rewards on that node are already lost. Propose
moves the same day.

1. Confirm the node is really gone, not a short page. The mirror lists 31 nodes over 2 pages (plan Section 2.5):

   ```sh
   agent health
   curl -s "https://mainnet-public.mirrornode.hedera.com/api/v1/network/nodes?limit=25"
   curl -s "https://mainnet-public.mirrornode.hedera.com/api/v1/network/nodes?limit=25&node.id=gt:35"
   curl -s "https://mainnet-public.mirrornode.hedera.com/api/v1/transactions?transactiontype=NODEDELETE&limit=5&order=desc"
   ```

   Key everything by `node_id`, not by node account ID (plan Section 2.1, "Node ID warning").

2. Find who is affected. The weekly crawl prints stake per removed node_id; `check` reads one account:

   ```sh
   agent crawl-accounts --all
   agent check 0.0.x
   ```

3. Alert affected clients now. A removed node pays 0, and its pending rewards are forfeited (plan Section 2.1,
   "Removed nodes earn 0"). There is no notification sender yet (the `notifications` table exists); until there
   is, contact clients by hand.

4. Propose moves the same day (allocator, Phase 2 B). The allocator already treats a node absent from the
   snapshot as no target.

---

## Node "leaving" announcement (human-confirmed)

**Shows up as:** an announcement, not an alert. A person confirms it.

**Rule (plan Phase 4 D):** trigger payouts for clients on that node, then propose moves.

1. Confirm the flag in the operator console (Phase 2 J, being built). The database reads confirmed flags with
   `leavingNodes` in `packages/db/src/controls.ts`.
2. Trigger payouts for clients on that node first, so pending rewards are paid before the node can go. The method
   is the one V7 tests (a 0-value transfer, plan Section 2.1 "Payout triggers"). The payout keeper (Phase 2 E,
   `apps/agent/src/jobs/payout-keeper.ts`) is being built; no CLI command triggers a payout yet.
3. Then propose moves, as in [Node removal](#node-removal) step 4.

---

<a id="key-compromise"></a>

## Suspected key compromise

**Shows up as:** unexpected transactions from the agent account, a `kms` alert, or a CloudTrail finding.

**Rule (plan Phase 4 D):** kill switch. Rotate the operator key with the recovery key. Tell clients. Audit
CloudTrail.

1. Kill switch on proposals **and** fee pulls (Phase 2 J, being built; see Conventions).
2. Look at what the agent account did:

   ```sh
   curl -s "https://mainnet-public.mirrornode.hedera.com/api/v1/transactions?account.id=<agent 0.0.x>&limit=50&order=desc"
   ```

3. Stop the KMS key from signing while you investigate. This also stops the ledger writer:

   ```sh
   aws kms disable-key --key-id alias/restaker-operator
   ```

4. Audit CloudTrail for every `Sign` call on the keys:

   ```sh
   aws cloudtrail lookup-events --lookup-attributes AttributeKey=EventName,AttributeValue=Sign --max-results 50
   ```

5. Rotate the operator key with the offline recovery key: a CryptoUpdate that sets the new key, signed by the
   recovery key and the new key (plan Phase 4 B2). The account ID stays the same, and the old operator key is not
   needed. The rotation transaction is being built (`packages/hedera/src/kms/rotation.ts`); there is no CLI command
   for it yet. Rehearse it on testnet first (plan Phase 4 B2 drill).
6. Tell clients. The allowance cap limits what a stolen key can pull (plan Section 8, O3). Point them to the
   FAQ's "How do I revoke the allowance?" (`docs/support/faq.md`).

---

## Wrong fee pulled

**Shows up as:** a support ticket, or a reconciliation mismatch.

**Rule (plan Phase 4 D):** refund transfer plus a `correction` message. Root cause analysis.

1. Kill switch on fee pulls (Phase 2 J, being built; see Conventions).
2. Check the pull on the mirror. It is flagged `is_approval`:

   ```sh
   curl -s "https://mainnet-public.mirrornode.hedera.com/api/v1/transactions/<pull tx id>"
   ```

   Compare it with the `fee_assessed` message on the ledger topic and with the formula in plan Section 3.2.

3. Refund the difference from the agent account to the holder. No CLI command sends it yet.
4. Publish a `correction` message naming the refund (`refundTx`, and `amt` in tinybar). The type exists in
   `packages/core/src/ledger/messages.ts`; it lowers revenue in the correction's period. Send it with
   `agent ledger-write`.
5. Root cause analysis before fee pulls go back on.

---

## Wallet regression

**Shows up as:** the nightly per-wallet test fails (plan Section 8, T10), or users report failed moves.

**Rule (plan Phase 4 D):** switch that wallet to the manual path. Notify users.

1. Switch that wallet to the guided manual path (move by hand, confirmed on the mirror; plan Section 8, T1). There
   is no per-wallet switch in `apps/web` yet.
2. Notify users of that wallet.
3. Check a user's move landed: `agent check 0.0.x`.

---

<a id="reserve-threshold"></a>

## 0.0.800 crosses the threshold

**Shows up as:** `agent report` marks R checks "advisory: reserve below threshold", and `agent reserve-monitor`
(being wired into the CLI) exits 1 with "ALERT: 0.0.800 reserve". There is no `agent health` check for it yet.

**Rule (plan Phase 4 D):** update projections and dashboard copy. Notify paid clients that all rates are falling
network-wide.

1. Read the reserve. The threshold is 85M HBAR = 8,500,000,000,000,000 tinybar (plan Section 2.1):

   ```sh
   curl -s "https://mainnet-public.mirrornode.hedera.com/api/v1/network/stake"
   agent report
   agent reserve-monitor          # b, daily drain and projected 85M dates (base and stress)
   ```

   Look at `unreserved_staking_reward_balance`. The daemon also archives a daily M1 reading of 0.0.800 at 00:30 UTC
   (`m1-account-0.0.800.json` in each period's archive directory).

2. Update projections and dashboard copy. Below 85M, every rate is multiplied by b(2−b) (plan Section 7.7).
3. Notify paid clients: all rates are falling network-wide, and fees fall with them (plan Section 7.7).

---

## 0.0.23 cluster moves

**Shows up as:** node_id 20 (account 0.0.23) pays the full rate again.

**Rule (plan Phase 4 D):** no action needed: realised-gap fees fall to 0. Update the public stats.

1. Confirm it. Node_id 20's `reward_rate_start` should equal R:

   ```sh
   curl -s "https://mainnet-public.mirrornode.hedera.com/api/v1/network/nodes?node.id=20"
   agent report
   ```

2. No action on fees: they use the realised gap, so they fall to 0 by themselves (plan Section 3.2).
3. Update the public stats.
