# Counsel brief (task A4 prep)

> **Draft for the owner. Not legal advice.** Claude prepared this from the build plan (Sections 1, 2.4, 3.1, 3.2,
> 3.8, 4.3 and 9) on 2026-12-06. The owner should check every fact, add the operator's details, and decide what to
> send. Nobody has been contacted.

Send one copy each to counsel in the **United States**, the **European Union** and **Nigeria**. Sections 1 to 3 are the
same for all three. Section 4 has the questions for each jurisdiction, plus the questions for all of them.

## 1. The product in one paragraph

Restaker is a non-custodial software service on the Hedera public network. Hedera holders earn a protocol staking
reward on HBAR they keep in their own account. The reward depends on which network node the account points its stake
at, and some nodes pay less or nothing (for example, nodes that were removed from the network, or nodes over the
protocol's stake cap). Each day Restaker reads public network data, finds accounts that earn less than they could,
and proposes a better node using a published, deterministic rule. The holder reviews the proposal and signs the
change in their own wallet. Restaker never holds keys or funds. A free tier gives the check and the move to everyone.
A paid tier charges a success fee of 15% of the **extra** reward the move produced, for 12 months, collected through a
capped allowance the holder approves. Every decision, fee and cost is written to a public ledger topic on Hedera.

## 2. Facts counsel needs

| Topic                                       | Fact                                                                                                                                                                                                                                                                                                                                                                                 | Plan section |
| ------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------ |
| Custody                                     | Non-custodial. The holder signs every stake change in their own wallet. Restaker never holds user keys or funds beyond fees already owed. Stake stays in the holder's own account; only the account's `staked_node_id` field changes.                                                                                                                                                | 3.1, 3.8     |
| What is signed                              | A Hedera `AccountUpdateTransaction` that sets only the account and `staked_node_id`. It is built when the holder clicks "Move", is valid for at most 180 seconds, and is paid by the holder (about $0.00022).                                                                                                                                                                        | 3.1          |
| Optional pre-approved moves                 | Holders (not on Ledger hardware wallets) may pre-sign a scheduled move for a date. Restaker's key can only **cancel** such a move. It can never create or change one. Only offered if testing confirms it works.                                                                                                                                                                     | 3.1          |
| Discretion                                  | None. The allocation rule is published, versioned and deterministic. The holder sees the recommended node **and** every other eligible node and may choose any of them. No move happens without a fresh holder signature.                                                                                                                                                            | 3.8          |
| Fee                                         | 15% of the realised **extra** reward, assessed monthly for 12 months after a move. Extra reward = stake × (new node's published rate − old node's published rate), summed over each reward period, from Restaker's archived network snapshots. For a removed node the old rate is 0. If the gap closes, the fee falls to 0.                                                          | 3.2          |
| Fee floor                                   | The paid tier is offered only when the projected 12-month fee is at least $5. Below that, the holder gets the free tier with no fee and no allowance.                                                                                                                                                                                                                                | 3.2          |
| Fee collection (allowance pull)             | The holder approves a Hedera HBAR allowance (HIP-336) once, for about $0.05. It is capped at the projected 12-month fee and shown before signing. Each month Restaker publishes the assessment, checks the allowance and balance, then pulls no more than the amount assessed. An internal limit caps pulls per holder per 30 days. The holder can revoke the allowance at any time. | 3.2          |
| Ledger hardware wallets                     | They cannot sign allowances. These holders get a monthly invoice they sign as a transfer. Payment is voluntary; unpaid invoices stop further managed service.                                                                                                                                                                                                                        | 3.2          |
| Public ledger (HCS)                         | One public Hedera Consensus Service topic records every decision, move, fee assessment, fee collection and cost. Decision and fee messages carry the holder's Hedera account ID, or a salted hash if the holder opts in. Anyone can recompute the fees from the topic and public network data.                                                                                       | 4.3          |
| No token                                    | Restaker issues no token, takes no deposits, and offers no yield of its own. The reward is the Hedera protocol's own staking reward, paid by the network.                                                                                                                                                                                                                            | 1, 3.8       |
| AI                                          | A language model writes plain-language explanations and answers questions. It never computes numbers and never sets transaction parameters.                                                                                                                                                                                                                                          | 3.5          |
| Free information                            | A public node-health page and account checker give the same information to everyone, with no fee and no wallet connection.                                                                                                                                                                                                                                                           | 3.8          |
| Disclosures planned before any paid service | Non-custodial; not investment advice; rates are set by the protocol and can fall; the fee basis and counterfactual; how to revoke the allowance; no guarantee; excluded jurisdictions.                                                                                                                                                                                               | 3.8          |
| Geo-restrictions until counsel opines       | Nigerian residents: no paid tier and no personalised recommendations. EU residents: no paid tier. US: paid tier off until a US opinion. By residency self-declaration plus an IP check.                                                                                                                                                                                              | 3.8          |
| Marketing                                   | No unsolicited on-chain messages to prospect accounts.                                                                                                                                                                                                                                                                                                                               | 3.8          |
| Fees switch on                              | Only after written legal opinions.                                                                                                                                                                                                                                                                                                                                                   | 3.8          |
| Operator                                    | The legal entity is not chosen yet. The owner adds residence and incorporation details.                                                                                                                                                                                                                                                                                              | 9            |
| Size                                        | Small. The plan's realistic revenue estimate is "low thousands of dollars a year".                                                                                                                                                                                                                                                                                                   | 1            |

**Regulatory sources the plan relies on** (counsel should read these, not this summary):

- US: [SEC staff statement on protocol staking, 2025-05-29](https://www.sec.gov/newsroom/speeches-statements/peirce-statement-protocol-staking-052925)
  and the [dissent](https://www.sec.gov/newsroom/speeches-statements/crenshaw-statement-protocol-staking-052925).
- EU: [ESMA Q&A 2067](https://www.esma.europa.eu/publications-data/questions-answers/2067) (self-staking) and
  [ESMA Q&A 2882](https://www.esma.europa.eu/publications-data/questions-answers/2882) (advice on crypto-assets).
- Nigeria: [SEC Nigeria proposed Rules on Digital and Virtual Asset Operations, Custody and Markets](https://sec.gov.ng/documents/1503/Proposed_Rules_on_Digital_and_Virtual_Asset_Operations_Custody_and_Markets.pdf)
  and the [consultation page](https://sec.gov.ng/for-investors/proposed-rules-digital-and-virtual-assets-operations-custody-and-markets/).

## 3. What we are asking for

1. A written opinion on the questions in Section 4 for your jurisdiction.
2. A fee quote and a timeline. The opinion gates the paid tier, so timing matters.
3. Comments on the planned disclosures and geo-restrictions above.

## 4. Questions (copied from build plan Section 9)

### United States

- Does preparing a holder-signed node change, with a fee on the extra reward, stay within the protocol-staking
  activities the SEC staff statement describes? Or is it advisory?
- Is an allowance-pulled success fee acceptable?
- Are any registrations needed?

### European Union

- Is a personalised node recommendation for a fee "advice on crypto-assets" under ESMA Q&A 2882?
- Is the free, equally accessible node-health page outside that?
- May EU users use the free move tool?

### Nigeria

- Are the proposed Rules in force?
- Does Restaker fall under Rule 4(6)(d) (non-custodial transaction-initiation tool), 4(7) (staking) or 4(11)
  (robo-advisory)?
- What is the registration path, given that the onboarding portal is reported inactive?
- Does the operator's own residence or place of incorporation change the analysis?

### All jurisdictions

- Wording of terms and disclosures.
- Consumer-law treatment of a counterfactual-based fee.
- Data protection for account IDs written to a public ledger.
- Trademark clearance for the chosen name.
- Which legal entity should operate the service.

## 5. Kinds of firms to approach

No firm has been named or contacted. Look for:

| Jurisdiction | Practice areas                                                                                 | Useful signs                                                                                                      |
| ------------ | ---------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| US           | Fintech and crypto regulatory (securities and investment-adviser law), plus money-transmission | Has advised on staking services or the SEC staff statement; can also cover consumer terms                         |
| EU           | MiCA and crypto-asset service provider (CASP) authorisation, financial-services regulatory     | Knows ESMA's advice perimeter; can cover GDPR for public-ledger data; ideally in an EU state the operator may use |
| Nigeria      | Capital-markets and SEC Nigeria digital-asset regulatory                                       | Has engaged with the SEC's proposed digital-asset rules or its registration and onboarding process                |
| Any          | Trademark clearance (US, EU, Nigeria)                                                          | Can run full searches for the name decision in `docs/naming/name-check.md`                                        |

Ways to find them without contacting anyone yet: public law-firm rankings for fintech and crypto practices, published
client alerts on the SEC staking statement, MiCA or the Nigerian rules, and referrals from the Hedera developer
community.
