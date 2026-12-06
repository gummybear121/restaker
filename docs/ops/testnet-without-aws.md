# Running the agent on testnet without AWS

The agent signs with two keys: the **operator** key (the agent account's key; pays for and signs bootstrap,
payout triggers and fee pulls) and the **ledger** key (the HCS ledger topic's submit key). On mainnet both live in
AWS KMS and nothing else is accepted ([agent-bootstrap.md](agent-bootstrap.md)). On **testnet only**, two
environment variables can stand in for them, so the whole flow can run with no AWS account and no money:

| Variable                     | Stands in for         | Value                                                          |
| ---------------------------- | --------------------- | -------------------------------------------------------------- |
| `AGENT_OPERATOR_PRIVATE_KEY` | `KMS_OPERATOR_KEY_ID` | the testnet agent account's private key                        |
| `AGENT_LEDGER_PRIVATE_KEY`   | `KMS_LEDGER_KEY_ID`   | the ledger topic's submit key (may be the same key on testnet) |

Both take a DER hex key (what portal.hedera.com shows, Ed25519 or ECDSA) or a `0x`-prefixed raw ECDSA key. Bare raw
hex is refused because it could be either key type. Rules the agent enforces:

- They need `LEDGER_NETWORK=testnet`. With `LEDGER_NETWORK=mainnet` (the default) every command refuses to start:
  "plain private keys are testnet only; use KMS on mainnet".
- If a KMS key ID is also set, KMS wins for that key.
- Key values never appear in logs or error messages; `agent health` names which signer is in use.

## 1. Create the testnet agent account

1. Sign in at [portal.hedera.com](https://portal.hedera.com) and create a **testnet** account (it comes with free
   testnet HBAR, refilled daily). Ed25519 or ECDSA both work.
2. Copy its account ID (`0.0.x`) and its **DER** private key. This key holds no value, but treat it as a secret
   anyway, and never use a mainnet key here.

The ledger key can simply be the same key. To keep them apart as on mainnet, generate a separate one straight into
the env file (nothing is printed):

```sh
cd apps/agent
printf 'AGENT_LEDGER_PRIVATE_KEY=%s\n' \
  "$(pnpm exec tsx -e 'import("@hiero-ledger/sdk").then(({ PrivateKey }) => console.log(PrivateKey.generateED25519().toStringDer()))')" \
  >> .env
```

## 2. Put the keys in `apps/agent/.env` (never commit it)

`.gitignore` ignores `.env` at every depth, so `apps/agent/.env` is never committed (`git check-ignore -v
apps/agent/.env` shows the rule). Do not put keys in `.env.example`, a launchd plist in this repo, or any other
tracked file.

```sh
# apps/agent/.env
LEDGER_NETWORK=testnet
AGENT_ACCOUNT_ID=0.0.x
AGENT_OPERATOR_PRIVATE_KEY=302e0201...        # from the portal
AGENT_LEDGER_PRIVATE_KEY=302e0201...          # same key, or generated as above
DATABASE_URL=postgres://restaker_app:restaker-app-local-only@127.0.0.1:5432/restaker
# LEDGER_TOPIC_ID=0.0.y                       # after step 4
```

The agent does not read `.env` files by itself. Load it with Node's `--env-file` through this helper (paths are
relative to `apps/agent`), or `export` the same variables in your shell instead:

```sh
agent() { pnpm --filter @restaker/agent exec tsx --env-file=.env src/cli.ts "$@"; }
```

**Use a database you can throw away.** Ledger messages the testnet writer confirms count as published in the outbox,
and would not be sent again to the mainnet topic later. Before going to mainnet, reset the database (or point the
testnet trial at a separate one).

## 3. Check the setup

```sh
agent health
```

`kms` reports `skipped` with "signing with env keys, not KMS: operator: AGENT_OPERATOR_PRIVATE_KEY (ed25519, testnet
only), …", and `agent-balance` reads the testnet account from the testnet mirror.

## 4. Create the ledger topic (no database needed)

```sh
agent bootstrap topic             # dry run: prints submit key (the ledger key), no admin key, memo
agent bootstrap topic --execute   # creates it on testnet, paid by the agent account; note the topic ID
```

Add `LEDGER_TOPIC_ID=0.0.y` to `apps/agent/.env`, then check it on the testnet mirror:

```sh
agent bootstrap check-topic
```

`agent bootstrap keylist --recovery-key <DER public key> [--execute]` (the 1-of-2 key list) also works on testnet,
but is optional there.

## 5. Daily jobs and the ledger (database needed)

Start Postgres and migrate as in the README (`docker compose up -d --wait`, `db:migrate`), then:

```sh
agent db-import       # copy the archive into Postgres and queue its snapshot ledger messages
agent ledger-write    # sign with AGENT_LEDGER_PRIVATE_KEY and send pending messages to the testnet topic
agent ledger-write    # a minute later: confirm them on the testnet mirror
```

From then on, either run `agent daemon` in a terminal (it captures the snapshot each day at 00:00:20 UTC, then runs
the schedule in [agent-bootstrap.md, section 8](agent-bootstrap.md#8-daemon-schedule), publishing to the ledger after
each capture), or run the jobs by hand:

```sh
agent snapshot && agent propose && agent reconcile && agent pnl-daily && agent ledger-write
agent payout-keeper               # dry run; --execute sends payout triggers signed by the operator key
agent fee-engine                  # dry run; --execute assesses and, on testnet, pulls fees
```

### What needs what

| Command                                                                                                                                                                                                                                           | `DATABASE_URL` | Keys                                                                          |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------- | ----------------------------------------------------------------------------- |
| `bootstrap topic`, `bootstrap keylist`, `bootstrap check-topic`                                                                                                                                                                                   | no             | `AGENT_ACCOUNT_ID`, operator and ledger keys                                  |
| `snapshot`, `verify`, `report`, `check`, `reserve-monitor`                                                                                                                                                                                        | no             | none                                                                          |
| `health`                                                                                                                                                                                                                                          | optional       | none (names the signers in use)                                               |
| `ledger-write`                                                                                                                                                                                                                                    | yes            | `AGENT_ACCOUNT_ID`, `LEDGER_TOPIC_ID`, ledger key                             |
| `payout-keeper`                                                                                                                                                                                                                                   | yes            | `AGENT_ACCOUNT_ID`, operator key                                              |
| `fee-engine`                                                                                                                                                                                                                                      | yes            | `AGENT_ACCOUNT_ID`; operator key for testnet pulls                            |
| `db-import`, `propose`, `reconcile`, `allowances`, `pnl-daily`, `ledger-costs`, `ledger-capital`, `node-events`, `holder-alerts`, `shadow-check`, `ops`, `control`, `leaving`, `weekly-metrics`, `segment-stats`, `scan-losses`, `backfill-rates` | yes            | none (`allowances` also `AGENT_ACCOUNT_ID`)                                   |
| `daemon`                                                                                                                                                                                                                                          | optional       | without it, only the capture and reserve monitor run; ledger needs ledger key |

Snapshots and rates still come from the mainnet mirror (read-only, free); only what the agent signs goes to
testnet.

## 6. Run it on GitHub instead of a laptop

`.github/workflows/agent-daily.yml` runs one daemon pass (`agent daemon --once`) at 00:07 UTC and every three hours
after, on GitHub's servers (free for a public repo). It needs three repository secrets, set from `apps/agent/.env`
without printing them:

```sh
for p in AGENT_DATABASE_URL:DATABASE_URL AGENT_OPERATOR_PRIVATE_KEY:AGENT_OPERATOR_PRIVATE_KEY AGENT_LEDGER_PRIVATE_KEY:AGENT_LEDGER_PRIVATE_KEY; do
  grep "^${p#*:}=" apps/agent/.env | cut -d= -f2- | tr -d '\n' | gh secret set "${p%%:*}" -R gummybear121/restaker
done
```

The agent account and topic IDs are public and live in the workflow. The snapshot archive carries between runs in
the Actions cache. Start a run by hand with `gh workflow run agent-daily.yml`. Do not also run `agent daemon` on a
laptop against the same database and topic. Testnet only: on mainnet the keys live in KMS.
