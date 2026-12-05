# Agent bootstrap runbook (tasks C1–C3, F1–F3)

From "no AWS" to "the HCS ledger is live", in order. Every command below exists in this repo. Steps that send
mainnet transactions are marked **mainnet** and cost a few cents of HBAR, paid by the agent unless noted.

The rule behind all of it (build plan Section 3.6): the agent's keys live in AWS KMS and are never read out. No
private key of the agent ever sits in a file or an environment variable.

## 0. Prerequisites

- AWS account, the AWS CLI configured (`aws sts get-caller-identity` prints the account), region e.g. `us-east-1`.
- A testnet account from portal.hedera.com and its DER private key (testnet only; it holds no value).
- Postgres running and migrated (README), the archive imported (`agent db-import`).

## 1. V11 on testnet (gating)

Follow [`docs/verification/V11.md`](../verification/V11.md): create two **test** KMS keys, run `agent v11`, record
the evidence, schedule the test keys for deletion. Continue only if V11 passes. If Ed25519 passes, Ed25519 is the
production recipe (Section 3.6).

## 2. Production KMS keys (C1)

```sh
aws kms create-key --key-spec ECC_NIST_EDWARDS25519 --key-usage SIGN_VERIFY --description "restaker agent operator"
aws kms create-key --key-spec ECC_NIST_EDWARDS25519 --key-usage SIGN_VERIFY --description "restaker ledger submit"
aws kms create-alias --alias-name alias/restaker-operator --target-key-id <operator KeyId>
aws kms create-alias --alias-name alias/restaker-ledger --target-key-id <ledger KeyId>
```

Then (C3) give the runtime an IAM role or user limited to `kms:Sign` and `kms:GetPublicKey` on those two key ARNs,
and turn on CloudTrail. The setup user with broad KMS rights is for setup only.

**Recovery key (offline).** Generate an Ed25519 key on a machine that is not connected to a network, write it down
twice and store the copies in two physically separate places. Only its **public** key (DER hex) comes back to this
machine. It is the second key in the agent's 1-of-2 key list.

## 3. Create the agent account (C2): decision needed

An account can only be created by an existing account that pays for it (about $0.05) and, on mainnet, the new
account's key is the KMS operator key. Options, none of them yet chosen:

| Option                          | How                                                                                                                                                          | Trade-off                                                                                         |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------- |
| A. Auto-create by transfer      | Send HBAR from the builder's wallet to the operator key's alias (the Ed25519 public key as an account alias). The network creates the account with that key. | No key leaves any wallet. Needs a wallet that can send to a key alias; not verified for HashPack. |
| B. ECDSA operator key           | Use the ECDSA recipe (V11 b) for the operator key and send HBAR to its EVM address, which every Hedera wallet supports.                                      | Works with any wallet. The plan prefers Ed25519 (fewer conversion steps).                         |
| C. Builder-signed AccountCreate | Build an AccountCreate paid by the builder's account and sign it in the builder's wallet through `apps/web`.                                                 | Clean, but needs the Reown project ID (V1) first.                                                 |

Whichever is used, record the funding with:

```sh
agent ledger-capital <tinybar> <builder 0.0.x> <funding tx id> "agent account funding"
```

## 4. Key list (C2) **mainnet**

```sh
AGENT_ACCOUNT_ID=0.0.x KMS_OPERATOR_KEY_ID=alias/restaker-operator KMS_LEDGER_KEY_ID=alias/restaker-ledger \
  agent bootstrap keylist --recovery-key <recovery public key DER>            # dry run: prints the plan
  agent bootstrap keylist --recovery-key <recovery public key DER> --execute  # sends the CryptoUpdate
```

The account key becomes KeyList 1-of-2 {KMS operator, recovery}. KMS alone signs it.

## 5. Ledger topic (F1) **mainnet**

```sh
agent bootstrap topic             # dry run: submit key = KMS ledger key, admin key: none, memo restaker:ledger:v1
agent bootstrap topic --execute   # creates it; note the topic ID
LEDGER_TOPIC_ID=0.0.y agent bootstrap check-topic   # mirror check: no admin key, right submit key, no fees
```

Publish the topic ID in the README (Section 4.3).

## 6. Write the ledger (F2, F3) **mainnet**

```sh
LEDGER_TOPIC_ID=0.0.y agent ledger-write   # submits pending messages (snapshot:20792, capital:...)
LEDGER_TOPIC_ID=0.0.y agent ledger-write   # a minute later: confirms them on the mirror
```

From then on, the daemon queues each day's `snapshot` message (with `DATABASE_URL` set) and `ledger-write` sends
it. Set `AGENT_ACCOUNT_ID` for the daemon's `health` low-balance alert.

## 7. Exit criterion 5

"The mainnet agent account signs through KMS. The ledger topic has ≥7 `snapshot` messages." Seven daily runs
after step 6.
