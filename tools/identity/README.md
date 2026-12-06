# tools/identity

Agent identity and discoverability for Restaker: build plan Phase 2 task H and gating test **V16**. The result is
recorded in [`docs/verification/V16.md`](../../docs/verification/V16.md).

What is here now:

| File        | What it does                                                                                                                                                                                |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `render.ts` | Prints the HCS-11 profile and `/.well-known/restaker.json` from flags or `RESTAKER_*` variables. No network access. The builders are in `@restaker/core` (`packages/core/src/identity.ts`). |

The on-chain steps below are not scripted yet. They need `@hashgraphonline/standards-sdk`, which is **not installed**
(see "Dependency" at the end), and the funded mainnet agent account from V11.

## Render the documents

```sh
node tools/identity/render.ts both \
  --network mainnet --agent 0.0.<agent> --ledger-topic 0.0.<ledger> \
  --profile-topic none --uaid none \
  --website https://<site> --terms https://<site>/terms
```

- `profile`, `well-known` or `both` (default) picks the output.
- Every account, topic and UAID is an input. None is defaulted. `none` writes `null` in the well-known document, for a
  value that does not exist yet. The profile cannot be built without a UAID, because HCS-11 lists `uaid` as required.
- `algoVersion` in the well-known document is `ALGO_VERSION` from `packages/core/src/ledger/build.ts`, so the document
  changes with the build that serves it.

## V16: the pass design, step by step

Pass rule: the UAID resolves, the profile topic is readable, the registry entry is listed, and every cost is logged
as a `cost` ledger message. Record every transaction ID, the credits quoted and charged, and the SDK version in V16.md.

0. **Prerequisites.** The mainnet agent account exists, and its Ed25519 key is in KMS (V11). The ledger topic exists.
   The website serves the terms page. Record the HBAR balance before you start.

1. **DID and UAID (HCS-14).** HCS-11 says agents use the DID form, `uaid:did:…`.
   - `new HCS14Client({ client })`, then `createDid({ method: "hedera", client })`. This uses the optional peer
     `@hiero-did-sdk/registrar` **0.1.8**, and it creates a DID topic with the operator's key, so it costs a
     TopicCreate and a message. The DID is `did:hedera:mainnet:<base58 key>_<topic>`.
   - `createUaid(did, { uid: "0.0.<agent>", nativeId: "hedera:mainnet:0.0.<agent>" })`. Leave out
     `proto: "hcs-10"`, because Restaker runs no HCS-10 inbound topic. (The SDK adds `proto=hcs-10` itself if it
     creates the UAID inside `inscribeProfile`, so build the UAID first.)
   - Cross-check offline: `uaidFromDid(did, params)` in `@restaker/core` must return the same string.
   - The self-issued alternative, `uaid:aid:…`, needs no transaction (`uaidAid` in core), but HCS-11 asks for the DID
     form, and the spec and the SDK disagree on its hash key order (see V16.md).

2. **HCS-11 profile.** Render it with the UAID from step 1, then inscribe it as an HCS-1 file topic.
   - `HCS11Client.inscribeProfile` goes through the Kiloscribe inscription service
     (`@kiloscribe/inscription-sdk` 2.0.10-canary.9). It needs `auth.privateKey` or a WalletConnect `DAppSigner`.
     **A KMS key fits neither.** Pick one with the owner before running:
     (a) a separate, low-balance payer account whose plaintext key is used only for the inscription (check this
     against the "no plaintext production key" rule in Section 3.6); or
     (b) write the HCS-1 topic with our own HCS writer in `packages/hedera` (KMS), following the HCS-1 spec
     (<https://hol.org/docs/standards/hcs-1>). Then the profile does not depend on a third-party service.
   - Log `totalCostHbar` from the inscription result, and the transaction IDs.

3. **Account memo.** The profile is found through the agent account's memo: a CryptoUpdate setting it to
   `hcs11AccountMemo(<profile topic>)`, that is `hcs-11:hcs://1/0.0.<topic>`. KMS signs it. Check first that nothing
   else uses the agent account memo.

4. **Registry Broker (HOL).**
   - `new RegistryBrokerClient({ baseUrl: "https://hol.org/registry/api/v1" })`.
   - `authenticateWithLedgerCredentials({ accountId: "0.0.<agent>", network: "hedera:mainnet", sign })`. The `sign`
     callback is KMS: it signs the challenge message bytes and returns
     `{ signature: <base64>, signatureKind: "raw", publicKey: <Ed25519 public key> }`. Every broker endpoint used
     here, the quote included, requires this authentication.
   - `getRegistrationQuote(payload)`. **Stop** if `shortfallCredits > 0`, and ask the owner before buying credits.
     Log `requiredCredits`, `baseCredits`, `additionalCredits` and `additionalRegistries`.
   - The payload is `{ profile, registry: "hashgraph-online", communicationProtocol, endpoint, additionalRegistries: [] }`.
     The HOL docs say an ERC-8004 entry on SKALE is added at no extra credit when `additionalRegistries` is left out.
     The plan claims no ERC-8004 identity, so pass an empty list, and check that the quote lists no additional
     registry. Open question: which `communicationProtocol` and `endpoint` fit an agent with no chat endpoint. The
     docs' one-shot script requires an endpoint. Try the website URL in the quote first.
   - `registerAgent(payload)`. If the answer is pending or partial, poll with `waitForRegistrationCompletion(attemptId)`.
     Keep the returned `uaid`: the broker can return its own UAID, which differs from step 1. Record both.

5. **Check the pass rule.**
   - The UAID resolves: `GET https://hol.org/registry/api/v1/resolve/<uaid>` (and `/api/v1/uaids/validate/<uaid>`,
     which needs no authentication).
   - The profile topic is readable: `HCS11Client.fetchProfileByAccountId("0.0.<agent>", "mainnet")`, or read the
     topic from the mirror and reassemble the HCS-1 file.
   - The registry entry is listed: `GET https://hol.org/registry/api/v1/agents/<uaid>`, and a search for "Restaker".

6. **Log the cost.** One `cost` ledger message per cost event (`costLedgerMessage` in core):
   - `hedera_fee` in tinybar for every transaction (DID topic, profile inscription, memo update), with its `tx`. Read
     the amount from the mirror's `charged_tx_fee`.
   - `registry` for the broker credits. A credit is $0.01, so 1 credit = 10,000 `usd_micros`, with the invoice hash.
     If the credits were bought with HBAR, log the purchase transaction in tinybar.

7. **Publish.** Re-render `/.well-known/restaker.json` with the profile topic and the UAID, and serve it from the
   web app.

## Fallback (V16 fails, or the broker is blocked)

Publish the HCS-11 profile (steps 1 to 3) and `/.well-known/restaker.json` only, and skip the broker (steps 4 and 5's
registry checks). If the DID step also fails, publish the well-known document with `"uaid": null` and
`"hcs11ProfileTopicId": null`, and say so in V16.md. ERC-8004 is out: there is no registry on Hedera mainnet.

## Dependency (not added)

`@hashgraphonline/standards-sdk` **0.1.192** (latest on npm on 2026-12-06, published 2026-10-19). It is 32.7 MB
unpacked, in 2,727 files, before its own dependencies: `@hashgraph/sdk ^2.78.0` (the legacy SDK), `zod ^3.25.76`,
`viem`, `ethers`, `axios`, `@hashgraph/hedera-wallet-connect`, `@hashgraphonline/hashinal-wc` and
`@kiloscribe/inscription-sdk 2.0.10-canary.9`. Its optional peer `@hiero-did-sdk/registrar ^0.1.8` resolves to
exactly 0.1.8 (0.2.x is outside the range). If it is added, give `tools/identity` its own `package.json`, pin both
exactly, and keep it out of every other package (Section 3.7). Transactions cross package boundaries only as bytes.
