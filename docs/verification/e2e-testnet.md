# Testnet end-to-end (Phase 2 test plan)

> "Testnet end-to-end: propose → bytes → wallet sign → reconcile → trigger → assess → pull → HCS, nightly."
> (build plan Section 5, Phase 2, Test plan)

Status: **NOT RUN on testnet** (tooling ready; needs a funded testnet funder). Offline tests pass against an
in-memory testnet. A dry run against the live testnet mirror passes.

Script: `apps/agent/src/verification/e2e-testnet.ts` (steps in `apps/agent/src/verification/e2e/run.ts`).

## What one run does

Every step uses the product's own code. The funder stands in for the agent account. A derived in-memory key
stands in for the holder's wallet.

| Step      | What happens                                                                                                                                                                                                                                                                                      | Pass rule                                                             |
| --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------- |
| setup     | The funder creates a holder account (default 10 HBAR) staked to `--from-node` (default 0).                                                                                                                                                                                                        | SUCCESS, and the mirror shows the account on that node                |
| propose   | `allocateWfV1` runs over a snapshot built from the live `/network/stake` and `/network/nodes`. Testnet nodes are all over `max_stake`, so wf-v1 proposes nothing (`no-capacity`). A **direct** proposal row then moves the holder to the lowest reachable other node. Both outcomes are recorded. | A proposal row (id `e2e-<run id>`, expiry 23:45 UTC of the period)    |
| move      | `prepareStakeMove` builds the bytes with memo `restaker:move:<proposal id>`. `stakeMoveProblems` and a decode check run on them. The holder key signs those exact bytes, then they are sent.                                                                                                      | No problems found; the move gets SUCCESS                              |
| reconcile | `runReconcile` runs against the testnet mirror with an in-memory `ReconcileStore`.                                                                                                                                                                                                                | Closed **executed**, path **direct**, with the move's transaction     |
| trigger   | `buildSignedPayoutTrigger` (one-tinybar method), with the funder as payer and only signer. Then `confirmPayoutTrigger`.                                                                                                                                                                           | Confirmed (the reward paid is 0: the holder was staked today)         |
| allowance | The holder signs `AccountAllowanceApproveTransaction` for `--allowance-tinybar` (default 1 HBAR) to the agent. The allowance is then read back with `fetchCryptoAllowance`.                                                                                                                       | SUCCESS, and the mirror shows the full grant                          |
| assess    | `assessFee` runs over one nominal period (see below). The ID comes from `feeAssessmentId`.                                                                                                                                                                                                        | Fee > 0                                                               |
| pull      | `pullLimit` (the spend limit) runs over the mirror's allowance and balance. Then `buildSignedFeePull` (testnet only) and `confirmFeePull`.                                                                                                                                                        | The full fee moved from the holder to the agent through the allowance |
| topic     | The funder creates a topic for the run (memo `restaker:e2e:<run id>`, submit key = funder, no admin key) and `checkLedgerTopic` checks it. With `--topic`, the given topic is used if its submit key is the funder's.                                                                             | No problems                                                           |
| hcs       | Five messages: `move_executed` (the reconciler's own payload, cross-checked against core's builder), `payout_trigger`, `allowance`, `fee_assessed` and `fee_collected`. Each is sent with `buildSignedLedgerMessage` and checked with `confirmLedgerMessage`.                                     | Each is SUCCESS on the topic, and the stored bytes equal the payload  |

**Nominal assessment.** A move made today has no rewarded period yet, so there is no realised extra reward
to charge. The harness assesses one period, the move's day D. It treats the new node as paying 10 tinybar per
HBAR more than the old node's published rate (`NOMINAL_RATE_GAP`). With 10 HBAR that gives 100 tinybar of
extra reward and a 15 tinybar fee. This tests the code path, the IDs, the pull and the messages. It does not
test the economics.

**Keys.** `TESTNET_FUNDER_KEY` is read from the environment only. The holder's key is derived as
Ed25519 from sha256(`restaker:e2e:holder:<run id>` ‖ funder raw key), the same scheme as V8's `derivedKey`.
No private key is ever written to the state file, the evidence or the log. Because the key can be derived
again, a run can resume in a new process, even the next day. The run stops with exit 65 if the derived key
does not match the public key recorded for the holder.

**Never sent twice.** Each transaction is saved as `pending` with its transaction ID before it is sent. A
re-run looks up a pending transaction on the mirror. If the transaction expired without being seen, it is
abandoned and rebuilt, and the retry goes to the next node. A failed check is final: it is stored in the
state file, nothing after it is sent, and a re-run reports the same failure (exit 1). To try again, start a
new run ID.

## How to run

From the workspace root (`T=apps/agent/node_modules/.bin/tsx`):

```sh
export TESTNET_FUNDER_ID=0.0.x
export TESTNET_FUNDER_KEY=<DER key>          # testnet only, never a mainnet key; set in the shell, not a file
$T apps/agent/src/verification/e2e-testnet.ts                       # dry run: live mirror reads, nothing sent
$T apps/agent/src/verification/e2e-testnet.ts --execute --out docs/verification/evidence/e2e-$(date -u +%Y%m%d).json
```

Options: `--run-id ID` (default: UTC date `YYYYMMDD`), `--state FILE` (default
`~/.restaker/verification/e2e-testnet-<run id>.json`), `--from-node N`, `--holder-hbar H` (≥ 7), and
`--allowance-tinybar T`. `--topic 0.0.x` writes to an existing topic instead of creating one per run.

Cost per run: about 22 HBAR of funder balance must be present (10 for the holder plus 12 as headroom for
maximum fees). Actual fees are well under 1 HBAR. The holder's HBAR stays in the test account.

Exit codes: 0 pass (or dry run done); 1 a check failed (see `failure` in the evidence); 2 error (for example a
lost connection: re-run the same command); 64 usage or env; 65 precondition (funder balance, another funder's
state, a proposal that expired unsent, wrong funder key); 75 too early or still in flight (mirror lag, or after
23:45 UTC): re-run at the time given.

The evidence JSON has the run ID, funder, holder and topic. For each step it records the status
(`pass` / `fail` / `dry-run`), every transaction ID with its status, consensus time and mirror URL, and the
step's details (proposal, reconcile close, trigger and pull confirmations, the assessment, every message
payload with its topic sequence number and running hash). It ends with a verdict:
`PASS`, `FAIL`, `INCOMPLETE` or `DRY RUN`.

## Nightly schedule

Run it once a day after the 00:05 UTC snapshot and well before the 23:45 signing close, for example at
02:30 UTC. Each night gets a new run ID (the date), so each night is a new holder and a new topic. If a run is
interrupted, re-running the same command the same day resumes it. cron example (secrets come from the
environment of the job runner, never from the crontab file):

```cron
30 2 * * *  cd /srv/restaker && apps/agent/node_modules/.bin/tsx apps/agent/src/verification/e2e-testnet.ts --execute --out docs/verification/evidence/e2e-$(date -u +\%Y\%m\%d).json
45 2 * * *  cd /srv/restaker && apps/agent/node_modules/.bin/tsx apps/agent/src/verification/e2e-testnet.ts --execute --out docs/verification/evidence/e2e-$(date -u +\%Y\%m\%d).json
```

The second entry is the resume pass. It sends nothing if the first run finished, and it completes a run
that stopped with exit 2 or 75. Alert on any non-zero exit from the second pass. Exit 1 is a product
failure: read `failure` in the evidence. Exit 2 or 75 means the run is unfinished, and a manual run with
`--run-id <date>` resumes it.

## Offline tests

`apps/agent/src/verification/e2e-testnet.test.ts` runs the whole flow against
`e2e/fake-e2e-testnet.ts`. The fake decodes transactions as the network would, checks the payer,
account-key, allowance-owner and submit-key signatures, applies allowances, and serves the mirror shapes.
The tests cover:

- a full pass with one of each transaction, and a re-run that sends nothing;
- resuming after a dropped response between send and record, and after mirror lag;
- resuming with the derived key, and refusing a different funder key;
- a failed reconcile (mirror shows no memo, so the close is path manual);
- a pull the network refuses;
- a pull the spend limit refuses before sending;
- a dry run without the key;
- the signing-close gate;
- refusals of bad usage or env;
- writing to a given `--topic`.

## Gaps

- Not yet run on testnet: no funded funder is configured.
- The assessment is nominal (see above). A real realised-gain assessment needs the fee engine over
  rewarded periods (D+1 onward), so it needs a second run on a later day.
- The "wallet" is an in-memory key signing the prepared bytes. Real wallets are covered by V1 and the Phase 3
  per-wallet runs.
- wf-v1 never proposes on testnet (all nodes are over `max_stake`), so the proposal comes from the direct path.
  The allocator's verdict and the room check are recorded as information only.
- The trigger pays 0 because the holder was staked the same day. V7 covers a trigger that pays out.
