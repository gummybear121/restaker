# Restaker build plan: from an empty folder to a mainnet launch

Plan date: 2026-12-05. All live figures are from the Hedera mainnet mirror node on 2026-12-05, for the staking period 2026-12-05 00:00 UTC to 2026-12-06 00:00 UTC (epoch day 20792), unless stated otherwise. Prices use the network exchange rate of the day: **1 HBAR ≈ $0.0446** ([mirror /network/exchangerate](https://mainnet-public.mirrornode.hedera.com/api/v1/network/exchangerate)). One research note used the CoinGecko price of $0.04423 ([CoinGecko](https://api.coingecko.com/api/v3/simple/price?ids=hedera-hashgraph&vs_currencies=usd)). Dollar figures copied from that note keep its price. Dollar figures this plan computes itself use $0.0446.

How to read this plan. A fact with a link comes from the research notes and keeps their source. A line marked **[COMPUTED]** is arithmetic done for this plan on cited numbers. A line marked **[ESTIMATE]** is a judgment, not a measured fact. A line marked **[UNVERIFIED → Vn]** is something the notes could not confirm. Each one has a verification test with ID Vn, a pass rule and a fallback design in Section 5.

---

## 1. Summary

**What Restaker is.** Restaker is a non-custodial agent on Hedera mainnet. It has its own Hedera account. Each UTC day it reads every consensus node's stake and reward rate. It finds holder accounts that lose staking rewards. It picks a safe target node with a capacity-aware algorithm. It prepares an `AccountUpdateTransaction.setStakedNodeId()` that the holder signs in their own wallet. It never holds user keys. It collects a success fee from the extra reward through a capped HIP-336 HBAR allowance. It writes every decision, gain, fee and cost to a public HCS topic.

**Who pays.** Holders pay. The fee is **15% of the extra reward** for **12 months after a move**. The agent pulls it monthly through an allowance the holder approves once. Ledger users cannot approve allowances, so they sign a monthly fee transfer instead (Section 3.2). Holders whose projected fee is under the floor get the free tier: the check and a one-click move, with no fee.

**Why now.** There are three reasons.
- **2,968 accounts holding 339.16M HBAR are staked to node IDs that no longer exist. They earn 0%.** Moving them gains the full rate, about **6.15M HBAR a year (about $272k)** in total ([market notes, crawl of all 105,672 accounts ≥10k HBAR via mirror /accounts](https://mainnet-public.mirrornode.hedera.com/api/v1/accounts?account.balance=gte:100000000000000&limit=100&balance=true); [Hedera docs: staking](https://docs.hedera.com/hedera/core-concepts/staking/staking)). The raw crawl file reproduces this total. [COMPUTED]
- **Node 0.0.23 has 930.66M HBAR of rewarded stake against a 450M cap.** Its rate is **2401** tinybar per HBAR per day, while nodes with room pay **4967** (1.813% APR). Six nodes are over the cap. Together they forgo about **27,500 HBAR a day** ([mirror /network/nodes](https://mainnet-public.mirrornode.hedera.com/api/v1/network/nodes?limit=25); [page 2](https://mainnet-public.mirrornode.hedera.com/api/v1/network/nodes?limit=25&node.id=gt:35)).
- Nobody automates native HBAR node selection today. HashPack leaves the node choice to the user ([HashPack FAQ](https://www.hashpack.app/post/hedera-staking-rewards-faq-hashpack-web3-wallet)). A GitHub search on 2026-12-05 found no node rebalancer. The closest hackathon entry is "merc", a market maker for the liquid staking token ([merc](https://github.com/DikshitRJ/merc)). Small scripts such as [CompIt](https://github.com/HappyCatProductions/compit) only trigger payouts.

**The honest market size.** Outside one large staker on 0.0.23, the extra reward on offer is about **$370k a year** in total. A 15% fee at full capture is about **$56k a year** [COMPUTED]. Realistic capture of a few percent gives **low thousands of dollars a year** [ESTIMATE, market notes]. The pool also shrinks as stake rebalances. Restaker is a small, honest utility business. It is not a large one unless it wins wallet or custodian distribution.

**The 4 phases.**
1. **Phase 1. Verify and build the foundation (about 2 weeks).** Run every gating test: wallets, schedules, batches, payout trigger, 0.0.121, KMS. Then build the snapshot archive and the reward engine with golden tests on real mainnet data.
2. **Phase 2. Agent core (about 4 weeks).** Opportunity scanner, allocation optimizer, move preparation, reconciliation, payout keeper, HCS ledger, agent identity and the fee engine.
3. **Phase 3. User product (about 4 weeks).** Web app with WalletConnect, onboarding (check, move, allowance), gains-vs-counterfactual dashboard, notifications, LLM explanations, support. Ends with a closed mainnet beta with no fees.
4. **Phase 4. Production launch and operations (about 6 weeks).** Legal opinions and geo-gating, security review, monitoring and runbooks, one full real fee cycle, public launch, customer acquisition and post-launch metrics.

All durations are estimates (Section 6).

**Where the hackathon fits.** The ETHGlobal Agentic Markets build deadline is **Sun 2026-12-06, 12:00 PM ET (17:00 UTC)**. That is **day 2 of Phase 1**. The plan submits a truthful snapshot of Phase 1 work as a side task: the agent account, the HCS ledger with real daily snapshots and real costs, the gating test results and the free checker if it is ready. It does not reorder or shorten Phase 1. The protocol makes success-fee revenue impossible before the deadline. A move on day D forfeits day D. Extra reward accrues from D+1 and is paid only on the next trigger after 00:00 UTC on D+2 (Section 2). The submission must therefore not claim revenue. Details are in Section 5, Phase 1, task group H.

---

## 2. What the research established

### 2.1 Verified facts the design depends on

| Topic | Fact | Source |
|---|---|---|
| Network rate R | `R = perHbarRewardRate × b(2−b) × min(1, maxStakeRewarded / T)`. T is the total rewarded stake at the start of the ending period. b = clamp(0.0.800 unreserved balance / 85M HBAR, 0..1). BigDecimal, rounding down. | [EndOfStakingPeriodUpdater.java](https://github.com/hiero-ledger/hiero-consensus-node/blob/51e42c3db2095235f60d9fd1e4fa6f00fc18e41f/hedera-node/hedera-token-service-impl/src/main/java/com/hedera/node/app/service/token/impl/handlers/staking/EndOfStakingPeriodUpdater.java); [HIP-782](https://hips.hedera.com/hip/hip-782) |
| Defaults | `perHbarRewardRate` 6849 (2.5% APR), `maxStakeRewarded` 6.5B HBAR, `rewardBalanceThreshold` 85M, `maxStake` 450M, `minStake` 0, `requireMinStakeToReward` false, `periodMins` 1440, `numStoredPeriods` 365 | [StakingConfig.java](https://github.com/hiero-ledger/hiero-consensus-node/blob/51e42c3db2095235f60d9fd1e4fa6f00fc18e41f/hedera-node/hedera-config/src/main/java/com/hedera/node/config/data/StakingConfig.java) |
| Live R | `max_staking_reward_rate_per_hbar` = 4967 (1.813% simple APR). This equals floor(6849 × 6.5B / 8,962,540,421). Unreserved 0.0.800 balance is 97.91M, above 85M, so b = 1. The mainnet value 6849 is inferred from this arithmetic, because file 0.0.121 was not read **[UNVERIFIED → V9]**. | [mirror /network/stake](https://mainnet-public.mirrornode.hedera.com/api/v1/network/stake) |
| Units | `reward_rate_start` is tinybar per whole HBAR for the last period. Rewards count whole HBAR only (2.5 HBAR earns as 2). Live check: 0.0.10928850 was paid 18,983.56 HBAR on about 790.67M = 2401, matching its node's rate. | [mirror OpenAPI](https://mainnet-public.mirrornode.hedera.com/api/v1/docs/openapi.yml); [StakingRewardsApi.java](https://github.com/hiero-ledger/hiero-consensus-node/blob/51e42c3db2095235f60d9fd1e4fa6f00fc18e41f/hedera-node/hedera-token-service/src/main/java/com/hedera/node/app/service/token/api/StakingRewardsApi.java); [rewards 0.0.10928850](https://mainnet-public.mirrornode.hedera.com/api/v1/accounts/0.0.10928850/rewards?limit=100) |
| Cap behaviour | If a node's rewarded stake at period start S > 450M, its rate is `floor(R × 450M / S)`, shared by all its stakers. Only `stake_rewarded` counts. Declined stake never dilutes the rate. Live: 4967 × 450 / 930.66 = 2401 ✓. | [EndOfStakingPeriodUtils.java](https://github.com/hiero-ledger/hiero-consensus-node/blob/51e42c3db2095235f60d9fd1e4fa6f00fc18e41f/hedera-node/hedera-token-service-impl/src/main/java/com/hedera/node/app/service/token/impl/handlers/staking/EndOfStakingPeriodUtils.java); [HIP-406](https://hips.hedera.com/hip/hip-406) |
| Moving stake does not change R | R depends only on T and 0.0.800. Moving stake between live nodes leaves R unchanged. Adding new reward stake lowers R while T > 6.5B. | [EndOfStakingPeriodUpdater.java](https://github.com/hiero-ledger/hiero-consensus-node/blob/51e42c3db2095235f60d9fd1e4fa6f00fc18e41f/hedera-node/hedera-token-service-impl/src/main/java/com/hedera/node/app/service/token/impl/handlers/staking/EndOfStakingPeriodUpdater.java) |
| Staking period | One UTC day. The snapshot is taken at the first transaction after 00:00 UTC, which emits a `NODESTAKEUPDATE` record. Live records land 0.009–0.147 s after midnight. | [StakingRewardsApi.java](https://github.com/hiero-ledger/hiero-consensus-node/blob/51e42c3db2095235f60d9fd1e4fa6f00fc18e41f/hedera-node/hedera-token-service/src/main/java/com/hedera/node/app/service/token/api/StakingRewardsApi.java); [mirror NODESTAKEUPDATE](https://mainnet-public.mirrornode.hedera.com/api/v1/transactions?transactiontype=NODESTAKEUPDATE&limit=25&order=desc) |
| Cost of a switch | A change of `staked_node_id` first pays pending rewards up to the previous day. It then sets `stakePeriodStart = today`. **The switch day earns nothing on either node**, whatever the time of day. Cost = one day at the old rate + about $0.00022. | [StakePeriodManager.java](https://github.com/hiero-ledger/hiero-consensus-node/blob/51e42c3db2095235f60d9fd1e4fa6f00fc18e41f/hedera-node/hedera-token-service-impl/src/main/java/com/hedera/node/app/service/token/impl/handlers/staking/StakePeriodManager.java); [StakingRewardsHandlerImpl.java](https://github.com/hiero-ledger/hiero-consensus-node/blob/51e42c3db2095235f60d9fd1e4fa6f00fc18e41f/hedera-node/hedera-token-service-impl/src/main/java/com/hedera/node/app/service/token/impl/handlers/staking/StakingRewardsHandlerImpl.java). Live payout inside CryptoUpdate: [mirror CRYPTOUPDATEACCOUNT](https://mainnet-public.mirrornode.hedera.com/api/v1/transactions?transactiontype=CRYPTOUPDATEACCOUNT&limit=15&order=desc&result=success) |
| Payout triggers | Rewards are paid only when the staked account's balance changes or its stake settings change. Live: a 20 HBAR inbound transfer from 0.0.9203808 to 0.0.10928850 each day at about 11:00 UTC is followed by that day's payout. Per source code, a 0-value entry in a CryptoTransfer adds the account as a reward receiver without its signature. This has not been tested live **[UNVERIFIED → V7]**. | [StakingRewardsHelper.java](https://github.com/hiero-ledger/hiero-consensus-node/blob/51e42c3db2095235f60d9fd1e4fa6f00fc18e41f/hedera-node/hedera-token-service-impl/src/main/java/com/hedera/node/app/service/token/impl/handlers/staking/StakingRewardsHelper.java); [RecordFinalizer.java](https://github.com/hiero-ledger/hiero-consensus-node/blob/51e42c3db2095235f60d9fd1e4fa6f00fc18e41f/hedera-node/hedera-app/src/main/java/com/hedera/node/app/workflows/handle/dispatch/RecordFinalizer.java); [transactions 0.0.10928850](https://mainnet-public.mirrornode.hedera.com/api/v1/transactions?account.id=0.0.10928850&limit=25&order=desc) |
| 365-day forfeit | Periods older than 365 are dropped when rewards are finally paid. | [StakingRewardsApi.java](https://github.com/hiero-ledger/hiero-consensus-node/blob/51e42c3db2095235f60d9fd1e4fa6f00fc18e41f/hedera-node/hedera-token-service/src/main/java/com/hedera/node/app/service/token/api/StakingRewardsApi.java); [Hedera docs: staking](https://docs.hedera.com/hedera/core-concepts/staking/staking) |
| Removed nodes earn 0 | A deleted node gets rate 0, and pending rewards are forfeited (`computeRewardFromDetails` returns 0). Live proof: 0.0.10223690 on removed node_id 27 received 327,518 HBAR with no staking reward paid. The mirror `pending_reward` for such accounts is phantom. Open issue #25701: "NodeDelete clears pending staking rewards without distributing them". | [StakingRewardsApi.java](https://github.com/hiero-ledger/hiero-consensus-node/blob/51e42c3db2095235f60d9fd1e4fa6f00fc18e41f/hedera-node/hedera-token-service/src/main/java/com/hedera/node/app/service/token/api/StakingRewardsApi.java); [transactions 0.0.10223690](https://mainnet-public.mirrornode.hedera.com/api/v1/transactions?account.id=0.0.10223690&limit=5&order=desc); [issue #25701](https://github.com/hiero-ledger/hiero-consensus-node/issues/25701) |
| Only the full account key can change stake | `CryptoUpdate` requires the target account's key (the full threshold for threshold keys). Anyone may pay. Hedera has no staking-only permission. Target must be a node in current network info, else `INVALID_STAKING_ID`. | [CryptoUpdateHandler.java](https://github.com/hiero-ledger/hiero-consensus-node/blob/51e42c3db2095235f60d9fd1e4fa6f00fc18e41f/hedera-node/hedera-token-service-impl/src/main/java/com/hedera/node/app/service/token/impl/handlers/CryptoUpdateHandler.java); [StakingValidator.java](https://github.com/hiero-ledger/hiero-consensus-node/blob/51e42c3db2095235f60d9fd1e4fa6f00fc18e41f/hedera-node/hedera-token-service-impl/src/main/java/com/hedera/node/app/service/token/impl/validators/StakingValidator.java) |
| One account, one node | An account stakes its whole balance to one node. A holder bigger than 450M (for example the 793.8M account 0.0.10928850) cannot fit one node without splitting into several accounts. | [HIP-406](https://hips.hedera.com/hip/hip-406); [account 0.0.10928850](https://mainnet-public.mirrornode.hedera.com/api/v1/accounts/0.0.10928850) |
| Scheduling | `CryptoUpdate` is in the default schedule whitelist. Long-term schedules up to 62 days. A scheduled staking CryptoUpdate executed on mainnet on 2026-11-23 (schedule 0.0.10964594). Pre-signed transactions are valid for at most 180 s. ScheduleCreate and ScheduleSign are not allowed inside atomic batches. | [SchedulingConfig.java](https://github.com/hiero-ledger/hiero-consensus-node/blob/51e42c3db2095235f60d9fd1e4fa6f00fc18e41f/hedera-node/hedera-config/src/main/java/com/hedera/node/config/data/SchedulingConfig.java); [schedule 0.0.10964594](https://mainnet.mirrornode.hedera.com/api/v1/schedules/0.0.10964594); [HederaConfig.java](https://github.com/hiero-ledger/hiero-consensus-node/blob/51e42c3db2095235f60d9fd1e4fa6f00fc18e41f/hedera-node/hedera-config/src/main/java/com/hedera/node/config/data/HederaConfig.java); [AtomicBatchConfig.java](https://github.com/hiero-ledger/hiero-consensus-node/blob/main/hedera-node/hedera-config/src/main/java/com/hedera/node/config/data/AtomicBatchConfig.java) |
| Fees | CryptoUpdate ≈ $0.00022 (measured median 493,088 tinybar). CryptoTransfer $0.0001. CryptoApproveAllowance ≈ $0.05 (measured median 110,432,969 tinybar). ConsensusSubmitMessage $0.0008 base (measured median ≈ $0.0003). ScheduleCreate $0.01. ScheduleSign $0.001. | [Hedera fees](https://docs.hedera.com/hedera/networks/mainnet/fees); [mirror CRYPTOUPDATEACCOUNT](https://mainnet-public.mirrornode.hedera.com/api/v1/transactions?transactiontype=CRYPTOUPDATEACCOUNT&limit=100&order=desc&result=success); [mirror CRYPTOAPPROVEALLOWANCE](https://mainnet-public.mirrornode.hedera.com/api/v1/transactions?transactiontype=CRYPTOAPPROVEALLOWANCE&limit=50&order=desc&result=success) |
| Allowances | HIP-336: the owner approves once, and the amount overwrites. **No expiry and no per-period cap.** The spender must be the payer of the pull. Pulls are flagged `is_approval` on the mirror. Limit of 100 allowances per account. | [HIP-336](https://github.com/hiero-ledger/hiero-improvement-proposals/blob/main/HIP/hip-336.md); [AdjustHbarChangesStep.java](https://github.com/hiero-ledger/hiero-consensus-node/blob/main/hedera-node/hedera-token-service-impl/src/main/java/com/hedera/node/app/service/token/impl/handlers/transfer/AdjustHbarChangesStep.java); [example tx](https://mainnet-public.mirrornode.hedera.com/api/v1/transactions/0.0.10231006-1796468737-462943879) |
| Mirror data limits | `/network/nodes` and `/network/stake` show only the latest snapshot. There is no history parameter and no `staked_node_id` filter on `/accounts`. Max 25 nodes per page. Public mirror is throttled at 50 RPS per IP, is "non-production" and has no SLA. `balance=false` silently drops the balance filter. Concurrent `account.balance` queries can return 429. | [mirror OpenAPI](https://mainnet-public.mirrornode.hedera.com/api/v1/docs/openapi.yml); [Hedera docs: mirror node](https://docs.hedera.com/hedera/core-concepts/mirror-nodes/hedera-mirror-node) |
| Intraday blind spot | Public REST shows start-of-period stake only. Live: contract account 0.0.1412503 sent out 374.7M HBAR at 23:55:22 UTC on Dec 4 and got it back at 00:10:27 UTC on Dec 5. 0.0.21 showed 253.5M at the snapshot but holds about 470M+ now. | [transactions 0.0.1412503](https://mainnet-public.mirrornode.hedera.com/api/v1/transactions?account.id=0.0.1412503&limit=8&order=desc) |
| Testnet limitation | Testnet and previewnet pay staking rewards, but every node is about 4× over the cap (≈1.81B against 450M). "Move to a node with room" cannot be reproduced there. | [testnet /network/nodes](https://testnet.mirrornode.hedera.com/api/v1/network/nodes); [testnet /network/stake](https://testnet.mirrornode.hedera.com/api/v1/network/stake) |
| Hooks and agent accounts | HIP-1195 hooks are Approved, not Final. `hooks.hooksEnabled` defaults to false, and hooks do not authorize CryptoUpdate. AI Agent Accounts are early access only. | [HIP-1195](https://github.com/hiero-ledger/hiero-improvement-proposals/blob/main/HIP/hip-1195.md); [HooksConfig.java](https://github.com/hiero-ledger/hiero-consensus-node/blob/main/hedera-node/hedera-config/src/main/java/com/hedera/node/config/data/HooksConfig.java); [hedera.com/agent-accounts](https://hedera.com/agent-accounts.md) |
| Ledger | Ledger app v1.9.4 signs a staking-only CryptoUpdate and shows "Stake to: Node N". It cannot sign ScheduleCreate, ScheduleSign, CryptoApproveAllowance, batch inner transactions or key changes. A CryptoUpdate with any extra field (for example an account memo) falls back to a generic "update account" screen. | [sign_transaction.c](https://github.com/LedgerHQ/app-hedera/blob/main/src/sign_transaction.c); [staking.c](https://github.com/LedgerHQ/app-hedera/blob/main/src/staking.c); [transaction_body.proto](https://github.com/LedgerHQ/app-hedera/blob/main/proto/transaction_body.proto) |

**Node ID warning.** Restaker must key everything by `node_id`, not by node account ID. They differ. 0.0.23 is **node_id 20**. Removed **node_id 23** is a different node. Removed node_id 3 is not 0.0.3 (node_id 0). Removed node_id 8 is not 0.0.8 (node_id 5). The live list has 31 node_ids: 0, 1, 4–7, 9–12, 15, 17–22, 25, 26, 30–39, 43, 49 ([mirror /network/nodes](https://mainnet-public.mirrornode.hedera.com/api/v1/network/nodes?limit=25)). `setStakedNodeId()` takes the node_id. The UI must show both forms.

### 2.2 Customer segments (counts from the crawl of every account ≥10k HBAR)

Source for this table: market notes' crawl of 105,672 accounts through [mirror /accounts](https://mainnet-public.mirrornode.hedera.com/api/v1/accounts?account.balance=gte:100000000000000&limit=100&balance=true). Dollar values are at $0.04423.

| Segment | Reward-earning accounts | HBAR | Extra reward per year if all move | Accounts gaining >$10/yr | >$100/yr |
|---|---|---|---|---|---|
| Staked to removed node_ids 2, 3, 8, 13, 14, 16, 23, 24, 27, 28, 29 | 2,968 | 339.16M | 6.15M HBAR ($272k) | 2,443 | 405 |
| 0.0.23 (node_id 20), all | 1,065 | 928.78M | 8.70M HBAR ($384.8k) | 569 | 67 |
| 0.0.23 without the 4-account cluster of about 812M | about 119M HBAR | — | about 1.1M HBAR ($49k) [ESTIMATE] | — | — |
| 0.0.8 (node_id 5) | 3,571 | 490.1M | 984k HBAR ($43.5k) | 463 | 39 |
| 0.0.34 (node_id 31) | 262 | 459.4M | $9.6k | 35 | — |
| 0.0.4 (node_id 1) | 3,466 | 434.1M | $2.7k | 37 | 1 |
| 0.0.15 (node_id 12) | 615 | 447.9M | $651 | 3 | — |

Key points about the segments.
- **The removed-node segment is the strongest.** The loss is 100%, not half. It does not depend on one whale. Hedera's own advice is to switch to an active node ([Hedera docs: staking](https://docs.hedera.com/hedera/core-concepts/staking/staking)). Many of these holders are probably dormant and hard to reach [ESTIMATE, market notes].
- **0.0.23 is one entity's problem.** A cluster of four accounts (0.0.10928850 at 793.8M plus three siblings), created within minutes on 2026-10-21, holds about 812M of the 930.7M. If that operator moves, the 0.0.23 gap disappears overnight. Its owner is unidentified ([account 0.0.10928850](https://mainnet-public.mirrornode.hedera.com/api/v1/accounts/0.0.10928850); [transactions 0.0.9203808](https://mainnet-public.mirrornode.hedera.com/api/v1/transactions?account.id=0.0.9203808&limit=25&order=desc)).
- **Small over-cap nodes fix themselves.** The 0.0.8 gap closes after about 56.5M HBAR leaves. The 0.0.34 gap closes after about 11.5M leaves ([mirror /network/nodes](https://mainnet-public.mirrornode.hedera.com/api/v1/network/nodes?limit=25)).
- **Custodians** (Copper, Anchorage, BitGo, Hex Trust, Archax, Taurus) offer HBAR staking. No source describes how they choose nodes ([The Block](https://www.theblock.co/post/310817/hedera-crypto-custodian-copper-institutional-access-hbar-tokens); [hedera.com BitGo case study](https://hedera.com/case-study/bitgo/)). They are B2B prospects for a later "node-health feed", not wallet users.
- Accounts under 10k HBAR were not crawled. Every "$10 a year" threshold is above 10k, so the ">$10" counts are complete ([market notes Q2 gaps](https://mainnet-public.mirrornode.hedera.com/api/v1/accounts?account.balance=gte:100000000000000&limit=100&balance=true)).

### 2.3 Competition

| Alternative | What it does | Fee |
|---|---|---|
| HashPack staking screen | The user picks the node. No full-node warning was found. | none ([HashPack FAQ](https://www.hashpack.app/post/hedera-staking-rewards-faq-hashpack-web3-wallet)) |
| HashScan node pages, mirror node | Read-only data | free ([Hedera docs: staking](https://docs.hedera.com/hedera/core-concepts/staking/staking)) |
| Stader HBARX | Liquid staking | 10% of rewards ([Stader](https://staderlabs.com/blog/hbarx-rewards-explained)) |
| Kraken Flexible / Auto Earn | Custodial earn | 30% of rewards ([Kraken](https://support.kraken.com/hc/en-us/articles/360037682011)) |
| CompIt | Daily 1-tinybar payout trigger | open source ([CompIt](https://github.com/HappyCatProductions/compit)) |
| HIP-1522 (Approved, not Final) | Lets contracts re-point their own stake through a system contract. Changing another account still needs that account's signature. | n/a ([HIP-1522](https://github.com/hiero-ledger/hiero-improvement-proposals/blob/main/HIP/hip-1522.md)) |

A manual move in HashPack costs about $0.00022 and is permanent until the node fills again. Restaker's value is therefore **detection and ongoing monitoring**, not the move itself. The biggest commercial threat is a wallet adding a "full node" badge [ESTIMATE, market notes].

### 2.4 Compliance constraints

- **US.** SEC staff (2025-05-29) treat protocol staking, including through third parties, as outside Howey. The statement excludes services that decide "whether, when, and how much" to stake, and it is not binding ([SEC Peirce statement](https://www.sec.gov/newsroom/speeches-statements/peirce-statement-protocol-staking-052925); [Crenshaw dissent](https://www.sec.gov/newsroom/speeches-statements/crenshaw-statement-protocol-staking-052925)). A fee to recommend node changes is a grey area.
- **EU.** MiCA does not regulate self-staking ([ESMA Q&A 2067](https://www.esma.europa.eu/publications-data/questions-answers/2067)). ESMA says the MiCA "advice" perimeter is broader than MiFID II's. A mere referral equally open to all "should not constitute a recommendation" ([ESMA Q&A 2882](https://www.esma.europa.eu/publications-data/questions-answers/2882)). A paid personal node recommendation could be crypto-asset advice that needs CASP authorisation.
- **Nigeria.** The SEC's **proposed** Rules list "non-custodial wallet interface or access services", "staking or validator-related services" and "robo-advisory" as VASP services. They apply to anyone who "targets Nigerian investors ... through digital channels". Rule 4(11)(a) covers services that "monitor, rebalance ... under a mandate", and 4(11)(f) explicitly covers AI tools. Rule 4(7) requires disclosure and "clear client consent". Their final status is disputed ([SEC Nigeria proposed rules PDF](https://sec.gov.ng/documents/1503/Proposed_Rules_on_Digital_and_Virtual_Asset_Operations_Custody_and_Markets.pdf); [consultation page](https://sec.gov.ng/for-investors/proposed-rules-digital-and-virtual-assets-operations-custody-and-markets/)).
- No regulator has spoken about node-selection optimizers specifically. No legal opinion has been sought yet.

### 2.5 Where the notes disagree, and how this plan resolves each case

| Topic | Figure A | Figure B | Resolution in this plan |
|---|---|---|---|
| 0.0.800 runway before rates fall | **About 29 days**: 12.9M HBAR of headroom ÷ 445k/day maximum payout, with no inflow ([staking notes; mirror /network/stake](https://mainnet-public.mirrornode.hedera.com/api/v1/network/stake)) | **About 50 days** (late January 2027): 12.9M ÷ measured net drain of about 261k/day from 2026-11-20 to 12-01 ([market notes; mirror 0.0.800 balances](https://mainnet-public.mirrornode.hedera.com/api/v1/balances?account.id=0.0.800&timestamp=lte:1764892800)) | They measure different things. 29 days is a gross worst case. 50 days is the recent net trend. **Base case: 50 days (about 2027-01-23). Stress case: 29 days (about 2027-01-03).** [COMPUTED dates] Measurement M1 in Phase 1 diffs 0.0.800 at each 00:00 UTC for 7 days. The engine reads b live every day, so no fixed runway is hard-coded. |
| Full rate today | **4967**, published `max_staking_reward_rate_per_hbar` ([mirror /network/stake](https://mainnet-public.mirrornode.hedera.com/api/v1/network/stake)) | **≈5175**, computed as 6849 × 6.5B / 8,602.4M, the sum of live nodes' `stake_rewarded` ([architecture notes](https://mainnet-public.mirrornode.hedera.com/api/v1/network/nodes?limit=50)) | 4967 is the rate for the period that started 2026-12-04, with T = 8,962.5M. 5175 is a projection for 2026-12-05 that assumes removed-node stake is **not** in T. The crawl shows 339.16M rewarded HBAR on removed nodes, and 8,602.4M + 339.2M = 8,941.6M is close to 8,962.5M [COMPUTED]. That **suggests** removed-node stake counts in T, but it is **[UNVERIFIED → V10]**. Until V10 passes, every user-facing gain and every fee uses the **published** R from the latest `/network/stake` (the lower, conservative figure). |
| Number of nodes | 25 (the page size of `/network/nodes`, `limit` max 25; earlier briefs used 25) | **31** live nodes over 2 pages ([page 1](https://mainnet-public.mirrornode.hedera.com/api/v1/network/nodes?limit=25), [page 2](https://mainnet-public.mirrornode.hedera.com/api/v1/network/nodes?limit=25&node.id=gt:35)) | **31.** The data pipeline must follow pagination (`links.next`) until it ends, and assert the node count against the previous day. |
| HashPack dApp listing | A listing form exists, but the page says "HashConnect integration is required" ([HashPack docs: dApp browser](https://docs.hashpack.app/dapp-developers/dapp-browser); [form](https://docs.google.com/forms/d/e/1FAIpQLSdw5MYbw0F10oyUgZBW_lmgupSchCESH6FNVu2TPpz-_dZD5g/viewform)) | "I found no public submission form" (market notes) | The form exists. The wallet notes found and linked it. The open question is whether a WalletConnect-only dApp qualifies, because HashPack is moving away from HashConnect. Ask HashPack (Section 9). Listing is a nice-to-have channel and does not block launch. |
| HIP-782 formula | `R × b × min(...)` (market notes' quote) | `R × b(2−b) × min(...)` ([source code](https://github.com/hiero-ledger/hiero-consensus-node/blob/51e42c3db2095235f60d9fd1e4fa6f00fc18e41f/hedera-node/hedera-token-service-impl/src/main/java/com/hedera/node/app/service/token/impl/handlers/staking/EndOfStakingPeriodUpdater.java)) | **b(2−b).** The code says so, and the HIP-782 text in the raw data contains `balanceRatio * (2 – balanceRatio)` ([HIP-782](https://hips.hedera.com/hip/hip-782)). The economics stress test also runs the linear form as a worse case. |
| Switch day | HIP-406 narrative case 4 can be read as "the old node still pays for the switch day" ([wallet notes](https://github.com/hiero-ledger/hiero-improvement-proposals/blob/main/HIP/hip-406.md)) | Code: the switch day is never rewarded on either node ([StakePeriodManager.java](https://github.com/hiero-ledger/hiero-consensus-node/blob/51e42c3db2095235f60d9fd1e4fa6f00fc18e41f/hedera-node/hedera-token-service-impl/src/main/java/com/hedera/node/app/service/token/impl/handlers/staking/StakePeriodManager.java)) | Model the **forfeit of one full day** (the code reading, and the conservative one). Confirm with **V8**. |
| Over-cap node count | 6 of 31 nodes over 450M on **rewarded** stake (staking and architecture notes) | 10 of 31 over 450M on **total** stake (wallet notes) | Only rewarded stake drives the cap, so **6** is the number that matters. The engine never uses total stake for the cap. |
| Max inner transactions per atomic batch | 25 (earlier notes) | 50 (main-branch default) ([AtomicBatchConfig.java](https://github.com/hiero-ledger/hiero-consensus-node/blob/main/hedera-node/hedera-config/src/main/java/com/hedera/node/config/data/AtomicBatchConfig.java)) | Restaker needs at most 2 inner transactions, so either limit works. V9 reads the mainnet value. |
| Owner of 0.0.1412503 | Market notes call it Stader's HBARX treasury, without a primary citation | Staking notes "attribute nothing" | **Treat the owner as unidentified.** The design only needs the behaviour: large flows across midnight. |
| Forgone reward on over-cap nodes | 27,495 HBAR/day (staking notes) | 27,474 HBAR/day (market notes) | Rounding differences on the same snapshot. The plan says "about 27,500 HBAR/day". |
| 0.0.23 history | Oversubscribed at about 52% of full rate since at least 2026-08-23 ([rewards 0.0.3452](https://mainnet-public.mirrornode.hedera.com/api/v1/accounts/0.0.3452/rewards?limit=12)) | "The condition is recent", because the 783M arrived 2026-11-17 ([transactions 0.0.8490652](https://mainnet-public.mirrornode.hedera.com/api/v1/transactions?account.id=0.0.8490652&limit=100&order=asc&timestamp=gte:1741960000)) | Both hold. The same funding chain (0.0.8490652) was large before September. Rates since 2026-08-23 are verified. Earlier history is unverified and not used in any claim. |

---

## 3. Key design decisions

### 3.1 Signing stays with the holder. The default is a direct wallet signature per move

**Decision.** The default path works like this.
1. The holder clicks "Move".
2. The API builds a fresh `AccountUpdateTransaction` with only `accountId` and `stakedNodeId` set. The transaction ID comes from the holder (the holder pays about $0.00022), and it has exactly one node account ID.
3. The web app sends the bytes to the wallet with `hedera_signAndExecuteTransaction` ([hedera-wallet-connect README](https://github.com/hashgraph/hedera-wallet-connect/blob/main/README.md); [HIP-820](https://github.com/hiero-ledger/hiero-improvement-proposals/blob/main/HIP/hip-820.md)).
4. The agent confirms on the mirror that `staked_node_id` changed and that the result is SUCCESS. Only then does it record `move_executed`.

The bytes are built on demand at click time, never in advance, because a signed transaction is valid for at most 180 s ([HederaConfig.java](https://github.com/hiero-ledger/hiero-consensus-node/blob/51e42c3db2095235f60d9fd1e4fa6f00fc18e41f/hedera-node/hedera-config/src/main/java/com/hedera/node/config/data/HederaConfig.java)). There is exactly one node account ID because the library's `signTransaction` signs only for `nodeAccountIds[0]` ([DAppSigner.ts](https://github.com/hashgraph/hedera-wallet-connect/blob/main/src/lib/dapp/DAppSigner.ts)). No account memo is set, so Ledger shows the clean "Stake to: Node N" screen ([staking.c](https://github.com/LedgerHQ/app-hedera/blob/main/src/staking.c)).

**Optional second path: pre-approved scheduled moves. Non-Ledger only, and only if V5 passes.**
1. The holder signs a `ScheduleCreate(CryptoUpdate → node X)` with `wait_for_expiry = true` and an expiry shortly before 00:00 UTC. The agent's key is the schedule's admin key.
2. The agent can **cancel** such a move (ScheduleDelete) but can never create or change one.
3. The holder may pre-sign 2–3 "options" for the same date. The agent deletes all but the best one.

A schedule can sit for up to 62 days. Each ScheduleCreate costs the agent about $0.01 ([wallet notes; HIP-423](https://github.com/hiero-ledger/hiero-improvement-proposals/blob/main/HIP/hip-423.md); [SchedulingConfig.java](https://github.com/hiero-ledger/hiero-consensus-node/blob/51e42c3db2095235f60d9fd1e4fa6f00fc18e41f/hedera-node/hedera-config/src/main/java/com/hedera/node/config/data/SchedulingConfig.java)). Identical schedules are rejected. A schedule executes "at the first available time slot after" expiry, so the buffer before midnight comes from V5's measurement.

**Ruled out, and why.**

| Mechanism | Why it is rejected |
|---|---|
| HIP-1195 hooks | Not enabled on mainnet (`hooksEnabled=false`). The only extension point is an allowance hook, which does not authorize CryptoUpdate ([HIP-1195](https://github.com/hiero-ledger/hiero-improvement-proposals/blob/main/HIP/hip-1195.md); [HooksConfig.java](https://github.com/hiero-ledger/hiero-consensus-node/blob/main/hedera-node/hedera-config/src/main/java/com/hedera/node/config/data/HooksConfig.java)) |
| Shared keys (ThresholdKey 1-of-[holder, agent] or KeyList 2-of-2) | Whoever satisfies the key can sign **any** transaction, including transfers. 1-of-2 is custody. 2-of-2 lets the agent block the holder. Ledger also cannot sign a key change ([sign_transaction.c](https://github.com/LedgerHQ/app-hedera/blob/main/src/sign_transaction.c)) |
| `staked_account_id` → agent account | The holder then earns nothing. Rewards accrue to the agent account and Restaker would have to pass them on, which is custody of rewards ([HIP-406](https://hips.hedera.com/hip/hip-406)) |
| Storing pre-signed CryptoUpdates | They expire within 180 s |
| Contract key + HIP-755 `authorizeSchedule` | No system-contract function was found that lets a contract read a pending schedule's body, so the contract cannot check that it only changes stake ([HIP-755](https://github.com/hiero-ledger/hiero-improvement-proposals/blob/main/HIP/hip-755.md)) |
| Hedera AI Agent Accounts | Early access only. A third-party roadmap puts mainnet at Q2 2027 ([hedera.com/agent-accounts](https://hedera.com/agent-accounts.md); [Genfinity](https://genfinity.io/2026/11/04/hedera-october-2026-intelligence-report/)) |

**If a wallet fails V1.** That wallet gets a guided manual path: "Open your wallet's staking screen and choose node_id N (account 0.0.M)". The agent then confirms the change on the mirror. The product still works. Only the in-app button is lost for that wallet.

### 3.2 Fee model: success fee through a capped allowance, 15% of extra reward, for 12 months

**Decision.**
- **Fee rate.** 15% of realised extra reward.
- **Assessment.** Monthly. Each holder is charged for 12 months after their move.
- **Collection.** The agent pulls the fee through a HIP-336 HBAR allowance. The holder approves it once for about $0.05 ([HIP-336](https://github.com/hiero-ledger/hiero-improvement-proposals/blob/main/HIP/hip-336.md)). The allowance is sized at most to the projected 12-month fee and shown in the UI before signing.
- **Formula.** Extra reward for a holder = Σ over rewarded periods p of `stake_p × (rate_new_p − rate_old_p)`.
  - `stake_p` is whole HBAR at the start of p, from mirror balance history.
  - `rate_new_p` and `rate_old_p` are the **published** `reward_rate_start` of the new and old node for p, from Restaker's own archived snapshots.
  - For a removed node, `rate_old_p = 0`.
  - The first assessment subtracts the forfeited switch day. If the gap falls to 0 (for example, the 0.0.23 whale leaves), the fee falls to 0 automatically.
- **Order of steps each month.**
  1. Trigger payout so the reward is realised.
  2. Publish `fee_assessed` to HCS.
  3. Pre-check the remaining allowance (`/accounts/{holder}/allowances/crypto?spender.id=`) and the holder's balance.
  4. Pull with `addApprovedHbarTransfer`, never more than assessed.
  5. Publish `fee_collected`.

  A failed pull still costs the agent about $0.0001 (measured, per the wallet notes' allowance research). Allowances have no expiry, so an in-code spend-limit policy caps pulls per holder per 30 days. Agent Kit's rolling `SpendLimitPolicy` is only an open request ([#1190](https://github.com/hashgraph/hedera-agent-kit-js/issues/1190)).
- **Ledger holders.** They cannot sign CryptoApproveAllowance ([transaction_body.proto](https://github.com/LedgerHQ/app-hedera/blob/main/proto/transaction_body.proto)). They get an invoice: a monthly `TransferTransaction` they sign. Payment is voluntary. Unpaid invoices stop further managed service.
- **Fee floor.** The paid tier is offered only when the projected 12-month fee is **at least $5** [decision, tunable after beta]. Below the floor, the holder gets the free tier: the check, the move button and alerts, with no fee and no allowance.
  - Thresholds at today's rates and $0.0446 [COMPUTED from the crawl]: about **41.2k HBAR** on a removed node (1,116 accounts, 303.3M HBAR qualify), about **79.8k** on 0.0.23 outside the large cluster (199 accounts, 93.9M), and about **372k** on 0.0.8 (117 accounts). The 0.0.8 gap closes after about 56.5M moves.
  - Why $5: the holder pays $0.05 once to approve. Restaker's variable cost is about $0.01–0.06 per client per month (Section 7). A $5 floor covers cost several times over. The wallet notes show smaller holders pay fees below the approval cost for months: 10k HBAR on 0.0.23 at 15% ≈ 1.16 HBAR a month (wallet notes, inference from the live rate gap).

**Why 15%.** Fees on staking reward elsewhere are 10% (Lido, Stader) and 30% (Kraken) ([Lido](https://lido.fi/how-lido-works/protocol-fee); [Stader](https://staderlabs.com/blog/hbarx-rewards-explained); [Kraken](https://support.kraken.com/hc/en-us/articles/360037682011)). Those are fees on the **total** reward. Restaker charges only on the **extra** reward, so 15% of the delta is cheaper for the holder than 10% of the total.

**Why a 12-month horizon.** For a removed-node holder the counterfactual is 0 forever. Charging 15% of all their future rewards would be unfair and hard to defend. Twelve months matches the allowance cap.

**Rejected alternatives.**
- **Subscription.** Most holders need to move only once, so a recurring fee is hard to justify (market notes Q4, inference).
- **One-time finder fee** (for example 30–60 days of projected gain, paid on the move). It is simpler to verify, but it charges before any extra reward exists. One large staker moving off 0.0.23 can also wipe out the projected gain (wallet and market notes, inference).
- **Pay-on-move inside an atomic batch.** Same flaw as the finder fee.

The batch "move + approve allowance" is kept as an optional onboarding path. It is used only if V6 passes, and never for Ledger users.

### 3.3 Allocation: capacity-aware water-filling with buffer, hysteresis and move limits

The reward curve is a hard cap, not a smooth curve. A node pays the full R until its rewarded stake passes 450M, then its rate falls as 1/S ([EndOfStakingPeriodUtils.java](https://github.com/hiero-ledger/hiero-consensus-node/blob/51e42c3db2095235f60d9fd1e4fa6f00fc18e41f/hedera-node/hedera-token-service-impl/src/main/java/com/hedera/node/app/service/token/impl/handlers/staking/EndOfStakingPeriodUtils.java)). Allocation is therefore a bin-filling problem. The design follows Lido's `MinFirstAllocationStrategy`, which fills the least-full buckets first ([Lido core](https://github.com/lidofinance/core/blob/HEAD/contracts/common/lib/MinFirstAllocationStrategy.sol)). Move throttling follows Jito's steward, which caps unstaking per cycle because "each redelegation costs roughly two epochs of yield" ([Jito steward parameters](https://go.jito.network/docs/stakenet/jito-steward/parameters/)).

**Algorithm `wf-v1` (deterministic, in `packages/core`, runs after each snapshot).**
1. **Inputs.** The snapshot (`stake_rewarded_j`, `max_stake_j` per node_id), the published R, and for each client: current node, whole-HBAR stake, decline flag and preferences.
2. **Eligible targets.** A node is excluded if any of these hold:
   - it is not in the latest snapshot;
   - it was touched by NODEUPDATE or NODEDELETE in the last 14 days, or carries a human-confirmed "leaving" flag;
   - it was created less than 14 days ago;
   - its own day-over-day `stake_rewarded` swung by more than 10% of `max_stake` in the last 14 days (the intraday-flow risk shown by 0.0.21);
   - its post-allocation fill would exceed `max_stake × (1 − β)`.
3. **Capacity.** `cap_j = max(0, max_stake_j × (1 − β) − stake_rewarded_j − already_assigned_j)`.
4. **Candidates.** Clients whose node has rate < R, or whose node_id is not in the snapshot (removed). A candidate moves only if both conditions hold:
   - **Hysteresis:** `R − rate_old ≥ δ`.
   - **Minimum gain:** `b × (R − rate_old) × H ≥ G_min`, with `G_min = 5 × b × rate_old` (five times the forfeited day) and H = 30 days.

   For removed nodes `rate_old = 0`. The forfeited day costs nothing, and the move is always worth it.
5. **Assignment.** Sort candidates by stake, largest first. Give each one the eligible node with the lowest fill factor `(stake_rewarded_j + assigned_j) / max_stake_j` that still has `cap_j ≥ b`.
6. **Crowding update.** After each assignment, update `assigned_j` and recompute the **source** node's projected rate. If the source drops back under the cap, the remaining candidates there no longer need to move.
7. **Limits.**
   - At most 1 move per client per 30 days.
   - Total HBAR sent to any node in one period ≤ 50% of its capacity.
   - Stop moving clients off a node once its projected rate is within δ of R.
8. **Output per client.** `{fromNode, toNode, projectedDailyGain, forfeit, breakevenDays, algoVersion, snapshotHash}`.

**Starting parameters** [decisions; tune with back-tests]:
- β = 10% (the notes suggest 5–10%; the higher end is chosen because of observed 374.7M swings around midnight);
- δ = 2% of R;
- H = 30 days;
- G_min = 5 × the forfeited day.

**Large single accounts.** An account above `450M × (1 − β)` cannot be placed. The 793.8M account 0.0.10928850 is the only live example. Restaker shows the math for splitting into several accounts. Only the holder can split, with their own transactions. This is a B2B conversation (Phase 4), not an automated move.

**Timing.**
- Every move on day D forfeits day D, whatever the hour. Proposals therefore go out right after the 00:00 snapshot, giving the holder the whole day ([architecture notes Q3](https://github.com/hiero-ledger/hiero-consensus-node/blob/main/hedera-node/hedera-token-service-impl/src/main/java/com/hedera/node/app/service/token/impl/handlers/staking/StakePeriodManager.java)).
- The target's room is re-checked when the holder clicks.
- Signing closes at **23:45 UTC**. A move that lands after midnight forfeits a different day than the one modelled.
- Idempotency key: (client, period).

**Systemic effects that the plan states openly.**
- Each move off an over-cap node raises total network payout. Fixing all of it adds up to about 27,500 HBAR a day, which drains 0.0.800 about 10% faster (market notes Q2, estimate).
- Moving removed-node stake to live nodes lowers R for everyone, **if** that stake is not already in T. 339M added to 8,602M would cut R by about 3.8% [COMPUTED]. V10 decides whether this effect exists. The ledger reports it either way.

### 3.4 Data: a paid mirror provider, the public mirror as fallback, and Restaker's own daily archive

**Decision.**
- **Primary source: Hgraph Developer** ($50/month, 3M requests/month, 6 RPS, 99% uptime target, GraphQL included) ([Hgraph pricing](https://docs.hgraph.com/overview/pricing)).
- **Fallback: the public mirror** (50 RPS per IP, no SLA) ([Hedera docs: mirror node](https://docs.hedera.com/hedera/core-concepts/mirror-nodes/hedera-mirror-node)).
- **Optional third source: Validation Cloud's free tier** (50M CU/month; no Hedera rate limits published) ([Validation Cloud](https://www.validationcloud.io/hedera)).
- **Failover.** Health-check every source. Fail over on 5xx, 429 or staleness: the newest `consensus_timestamp` compared with wall-clock time.
- **Restaker's own archive, from day one.** Public REST has no node history ([mirror OpenAPI](https://mainnet-public.mirrornode.hedera.com/api/v1/docs/openapi.yml)). Each period's raw `/network/nodes` (all pages) and `/network/stake` JSON is stored content-addressed (SHA-256) in Postgres and object storage. The hash goes to HCS. This archive is the golden-test corpus and the fee-basis evidence.

**New-period signal.**
1. At 00:00:20 UTC, poll `GET /api/v1/transactions?transactiontype=NODESTAKEUPDATE&timestamp=gte:<midnight>&limit=1` every 5 s until a record appears ([mirror NODESTAKEUPDATE](https://mainnet-public.mirrornode.hedera.com/api/v1/transactions?transactiontype=NODESTAKEUPDATE&limit=5&order=desc)).
2. Fetch every page of `/network/nodes` and `/network/stake`.
3. Assert `staking_period.from == midnight`.
4. Raise an alert if no record is seen by 00:05.

The engine never serves a recommendation from a snapshot whose `staking_period.from` is not today.

**Account discovery.** A weekly serial crawl of `/accounts?account.balance=gte:1000000000000` (about 1,057 pages of 100). It uses exponential backoff on 429 and **never** uses `balance=false` ([mirror /accounts pitfall](https://mainnet-public.mirrornode.hedera.com/api/v1/accounts?account.balance=gt:100000000000000&limit=5)). Client accounts are read daily, about 3 calls per client per day.

**History for back-tests.**
1. Hgraph GraphQL on the mirror's `node_stake` table, **if exposed: [UNVERIFIED → V13]** ([mirror node_stake migration](https://github.com/hiero-ledger/hiero-mirror-node/blob/main/importer/src/main/resources/db/migration/v1/V1.60.2__node_stake.sql)).
2. Rate-oracle reconstruction from accounts that claim daily (rate = payout ÷ whole-HBAR stake).
3. The own archive, going forward.

**Deferred.** A self-hosted mirror node would give exact intraday staker lists per node. Its cost was not researched. It is a Phase 4+ option, triggered only if Hgraph cannot serve per-node staker aggregates.

**Paid inputs.** Hgraph bills by card through Stripe, so this cost is **off-chain**. It is logged to HCS as a `cost` entry with an invoice hash. The notes found no Hedera-native paid data feed ([architecture notes Q4](https://docs.hgraph.com/overview/pricing)).

### 3.5 The LLM explains. It never computes or moves money

**Decision.** All numbers are deterministic code: rates, allocation, fees and P&L. The LLM has three jobs:
1. a plain-language explanation of each proposal;
2. answers to holder questions, grounded on that holder's decision JSON;
3. daily triage of off-chain node or Council announcements into a **suggested** "leaving" flag that a human must confirm.

Outputs are structured JSON validated with zod. LLM output never feeds transaction parameters.

**How inference is paid.**
- **Primary: Rhizo**, an OpenAI-compatible x402 seller on Hedera mainnet, paid in HBAR through the Blocky402 facilitator (`payTo` 0.0.10976418). Model: `anthropic/claude-haiku-4.5` at $1.20 input and $6.00 output per million tokens ([Rhizo /v1/models](https://api.rhizo.reza.dev/v1/models); [Blocky402 discovery](https://api.blocky402.com/discovery/resources?limit=100)). Each call is an on-chain HBAR transfer from the agent account. That gives a clean, HashScan-visible "pays its own inputs" line, logged to HCS with the x402 transaction ID and token counts.
- **Fallback 1:** the direct Anthropic API (`claude-haiku-5-5`, $0.10 / $0.50 per million tokens), logged as an off-chain cost ([Anthropic pricing](https://platform.claude.com/docs/en/about-claude/pricing)).
- **Fallback 2:** template text with no LLM.
- **Hard cap:** $2 a day of LLM spend, checked before each payment.

**Open points.** Rhizo is one third-party operator. Mainnet x402 volume on Hedera is thin: the facilitator had settled about $12 in total since August ([mirror 0.0.10571514](https://mainnet.mirrornode.hedera.com/api/v1/accounts/0.0.10571514)). How Rhizo's upfront `exact` price maps to tokens is **[UNVERIFIED → V17]**.

### 3.6 Keys: AWS KMS, Ed25519 by default, with the correct ECDSA recipe as the alternative

**Decision.**
- **Agent account key:** `KeyList` threshold 1-of-2 {KMS operator key, offline recovery key}. The operator key can then be rotated by CryptoUpdate without losing the account ID.
- **Operator key: AWS KMS `ECC_NIST_EDWARDS25519`,** signing with `ED25519_SHA_512` and `MessageType: RAW`. Per AWS docs, that is pure Ed25519, which should match Hedera ED25519. No live Hedera signature has been made yet **[UNVERIFIED → V11]** ([AWS What's New](https://aws.amazon.com/about-aws/whats-new/2025/11/aws-kms-edwards-curve-digital-signature-algorithm); [KMS Sign API](https://docs.aws.amazon.com/kms/latest/APIReference/API_Sign.html)).
- **HCS submit key:** a separate KMS key. A compromised web tier cannot forge ledger entries.
- **Ledger topic:** no admin key.
- **IAM:** only `kms:Sign` and `kms:GetPublicKey` on the two key ARNs. CloudTrail gives an independent signing log.
- **Wiring:** `Client.setOperatorWith(accountId, publicKey, signer)` and `Transaction.signWith()` in `@hiero-ledger/sdk` ([hiero-sdk-js](https://github.com/hiero-ledger/hiero-sdk-js)).

**ECDSA alternative (secp256k1).** Hedera ECDSA signs **keccak256(bytes)**. The correct steps are:
1. Compute keccak256 locally.
2. Call KMS `Sign` with `MessageType: DIGEST` and `ECDSA_SHA_256`.
3. DER-decode the result.
4. Normalise to low-s.
5. Output 64-byte r‖s.

Hedera's own AWS KMS tutorial sends the raw bytes with SHA-256 and returns DER unchanged. From the SDK source, that cannot match what the SDK verifies ([Hedera docs: AWS KMS](https://docs.hedera.com/native/tutorials/advanced/hsm-signing/aws-kms); [architecture notes Q5](https://github.com/hiero-ledger/hiero-sdk-js)). **Do not copy the tutorial.**

**Why Ed25519 is the default.** It has fewer conversion steps, so there are fewer ways to get it wrong. An EVM alias is not needed on mainnet, because there is no ERC-8004 registry on Hedera mainnet ([hedera-dev/erc-8004-contracts](https://github.com/hedera-dev/erc-8004-contracts)). ECDSA is used only if V11-ECDSA passes and an EVM identity is later required. Both paths are tested in V11 before any mainnet account is created.

### 3.7 Package layout: separate packages because the SDK versions conflict

The dependency graph has three hard conflicts ([architecture notes Q1](https://github.com/hashgraph/hedera-wallet-connect/blob/main/package.json)):
- `@hashgraph/hedera-wallet-connect` 2.1.3 pins `@hiero-ledger/sdk` to **exactly 2.79.0** and needs `@reown/appkit ^1.8.10`, while AppKit's latest is 2.0.0.
- Agent Kit 4.2.0 needs `@hiero-ledger/sdk ^2.90.1`.
- `@x402/hedera` 2.33.0 pins `@hiero-ledger/sdk` 2.90.1 ([x402 hedera package.json](https://github.com/x402-foundation/x402/blob/main/typescript/packages/mechanisms/hedera/package.json)).

`@hashgraphonline/standards-sdk` 0.1.192 still pulls in the legacy `@hashgraph/sdk ^2.78.0` and zod 3.

| Package | Purpose | Key pins |
|---|---|---|
| `apps/web` | Next.js UI and WalletConnect | `next` 16.5.0, `@hashgraph/hedera-wallet-connect` 2.1.3, `@hiero-ledger/sdk` **2.79.0** exact, `@reown/appkit` **1.8.24** (not 2.0.0) |
| `apps/api` | Fastify HTTP API | `fastify` 5.12.8, `@hiero-ledger/sdk` 2.90.1, `zod` 4.6.7 |
| `apps/agent` | pg-boss worker: snapshot, compute, ledger, fees, x402 | `pg-boss` 12.41.0, `@hiero-ledger/sdk` 2.90.1, `@x402/fetch`, `@x402/hedera` and `@x402/core` 2.33.0, `@aws-sdk/client-kms` 3.1185.0, `@anthropic-ai/sdk` 1.17.0 |
| `packages/core` | Pure functions: reward math, allocator, fee calculator, schemas. No SDK and no I/O. | `zod` 4.6.7 |
| `packages/hedera` | Mirror client with failover, transaction builders, KMS signer, HCS writer | `@hiero-ledger/sdk` 2.90.1. Used only by `apps/api` and `apps/agent`. |
| `packages/db` | Schema and migrations | `drizzle-orm` 0.45.4 |
| `tools/identity` | One-off HCS-11 / HCS-14 / HOL registration scripts | `@hashgraphonline/standards-sdk` 0.1.192 (brings `@hashgraph/sdk` and zod 3) |

Shared tooling: `pino` 10.4.0, `@opentelemetry/sdk-node` 0.302.0, `vitest` 5.1.2, `@hashgraph/hedera-local` 2.40.2, `@hashgraph/solo` 0.92.0. Versions are from the npm registry on 2026-12-05 ([npm @hiero-ledger/sdk](https://www.npmjs.com/package/@hiero-ledger/sdk); [npm @hashgraph/hedera-agent-kit](https://www.npmjs.com/package/@hashgraph/hedera-agent-kit)).

**Rules.**
- **Transactions cross package boundaries only as bytes (base64), never as objects.** Two SDK copies in one process risk `instanceof` failures.
- CI checks that every package keeps its pins.
- **Agent Kit is optional.** Its `update_account_tool` cannot set `stakedNodeId`. The schema has only `stakedAccountId` and `declineStakingReward`, and zod strips unknown keys ([account.zod.ts](https://github.com/hashgraph/hedera-agent-kit-js/blob/main/packages/core/src/shared/parameter-schemas/account.zod.ts)). The staking move is built with the raw SDK. If Agent Kit is used for the chat assistant, Restaker adds a custom `restaker_stake_to_node` tool in RETURN_BYTES mode. Contributing `stakedNodeId` upstream is a good public contribution.

### 3.8 Compliance posture: the holder decides, the rule is public, and fees wait for counsel

**Decisions.**
- **Non-custodial.** The holder signs every stake change and the allowance. Restaker never holds keys or funds beyond fees already owed.
- **No discretion.**
  - The allocation rule is published, versioned (`algo` tag in every HCS decision) and deterministic.
  - The holder sees the recommended node **and** the other eligible nodes, and may pick any of them.
  - Restaker never moves anything without a fresh signature. The scheduled "options" path keeps this, because the holder signs each option.
- **Free general notice by default.** The public node-health page and the account checker give the same information to everyone. That is the lowest-risk reading of ESMA Q&A 2882 ([ESMA Q&A 2882](https://www.esma.europa.eu/publications-data/questions-answers/2882)).
- **Disclosures and consent before any paid service.** These follow Nigeria Rule 4(7) as a global baseline ([SEC Nigeria proposed rules](https://sec.gov.ng/documents/1503/Proposed_Rules_on_Digital_and_Virtual_Asset_Operations_Custody_and_Markets.pdf)). The holder must see:
  - that the service is non-custodial;
  - that it is not investment advice;
  - that rates are set by the protocol and can fall (the HIP-782 reserve);
  - the fee basis and the counterfactual source;
  - how to revoke the allowance;
  - that there is no guarantee;
  - which jurisdictions are excluded.
- **Geo-restrictions until counsel opines.**
  - Nigerian residents: excluded from the paid tier and from personalised recommendations.
  - EU residents: excluded from the paid tier.
  - US: paid tier off until a US opinion is received.

  Restriction combines a residency self-declaration with an IP check. The IP geolocation provider was not researched and is chosen in Phase 4.
- **No unsolicited on-chain marketing.** No 0-value memo transfers to prospect accounts. The market notes flag them as spam and as "targeting" under the Nigerian Rules ([market notes Q5](https://sec.gov.ng/for-investors/proposed-rules-digital-and-virtual-assets-operations-custody-and-markets/)).
- **Fees switch on only after written legal opinions (Phase 4 gate).** Nothing here is legal advice.

### 3.9 Product name: "Restaker" carries a collision risk. Check before buying assets

"REStake" is an established Cosmos product by ECO Stake that uses authz grants to auto-compound for delegators ([eco-stake/restake-ui](https://www.github.com/eco-stake/restake-ui); [Everstake guide](https://everstake.one/blog/how-to-auto-compound-staking-rewards-in-cosmos-chains-with-restake-app)). In crypto, "restaking" usually means EigenLayer-style restaking, so users and judges may misread the name ([market notes Q3](https://www.github.com/eco-stake/restake-ui)). The notes contain **no trademark search**. This plan makes no claim about trademark status.

**Action (Phase 1, task group A).** Run trademark searches in the US, EU and Nigerian registers. Check domains, X, GitHub and npm handles, and app stores. Then decide. Candidate names for the same checks, **none of them checked yet**: "NodeRoom", "Stake Rehome", "HBAR Node Doctor", "Noderoute". The working name stays "Restaker" in code (`restaker:` memo prefixes, `p:"restaker"` in HCS). If the name changes, a new HCS protocol tag starts at `v:1`, and the old topic is closed with a final pointer message.

---

## 4. Architecture

### 4.1 Components

| # | Component | Package | What it does |
|---|---|---|---|
| 1 | Period detector | `apps/agent` | Waits for the `NODESTAKEUPDATE` record after 00:00 UTC (Section 3.4) |
| 2 | Snapshotter and archive | `apps/agent`, `packages/hedera` | Fetches every page of `/network/nodes` and `/network/stake`. Stores the raw JSON plus SHA-256 in Postgres and object storage. Asserts node count and `staking_period.from`. |
| 3 | Reward engine | `packages/core` | Pure functions: R from T and b, per-node rate with the cap, whole-HBAR rounding, projected rates after moves, switch-day forfeit, back-test replay |
| 4 | Opportunity scanner | `apps/agent` | Weekly crawl of accounts ≥10k HBAR plus a daily read of client accounts. Classifies each account: removed node, over-cap node, stale payout (>300 days), near-full node, fine. |
| 5 | Allocator `wf-v1` | `packages/core` | Section 3.3 |
| 6 | Move builder | `apps/api`, `packages/hedera` | Builds the unsigned CryptoUpdate bytes on demand, plus optional ScheduleCreate and batch bytes |
| 7 | Reconciler | `apps/agent` | Confirms each `staked_node_id` change and result on the mirror. Detects moves the holder made outside Restaker. |
| 8 | Payout keeper | `apps/agent` | Sends payout-trigger transfers before fee assessment and before the 365-day cut-off (the method depends on V7) |
| 9 | Fee engine | `packages/core`, `apps/agent` | Assessment (Section 3.2), allowance pull, Ledger invoices |
| 10 | Ledger writer | `apps/agent` | Transactional outbox → HCS. Idempotent on message ID. Stores sequence numbers. |
| 11 | Cost tracker | `apps/agent` | Records every HBAR the agent spends (HCS, transfers, x402) and every off-chain invoice |
| 12 | Explainer | `apps/agent` | LLM explanations and Q&A through x402 (Section 3.5) |
| 13 | Node-event watcher | `apps/agent` | Watches NODECREATE, NODEUPDATE, NODEDELETE and address-book changes. Queues LLM-triaged announcements for a human. |
| 14 | Reserve monitor | `apps/agent` | Tracks the 0.0.800 balance, unreserved balance and b. Projects the threshold date. |
| 15 | Web app | `apps/web` | Public node-health page, checker, wallet onboarding, dashboard, ledger replay page |
| 16 | Notifications | `apps/agent` | In-app and email alerts. Provider not yet chosen (Phase 3). |
| 17 | Identity | `tools/identity` | HCS-11 profile, HCS-14 UAID, HOL registry entry, `/.well-known/restaker.json` |
| 18 | Observability | all | pino logs, OpenTelemetry metrics and traces, alerts |

### 4.2 Data flow for one day

```
00:00:00  Consensus node writes NODESTAKEUPDATE
00:00:20  [1] detector polls the mirror ──► record found
          [2] snapshot: /network/nodes (all pages) + /network/stake ──► raw JSON + sha256 ──► outbox: t=snapshot
          [3] engine self-check: today's reward_rate_start vs yesterday's prediction ──► alert on mismatch
          [4] scanner: client states (removed / over-cap / stale)
          [5] allocator wf-v1 ──► proposals ──► outbox: t=decision
          [12] explainer (x402 paid) ──► text per proposal ──► outbox: t=cost
          [16] notify holders
during D  holder opens app ──► [6] fresh bytes ──► wallet signs and executes ──► [7] reconciler confirms ──► outbox: t=move_executed
23:45     signing window closes. Unsigned proposals expire.
D+1       new node's snapshot includes the holder. D+1 is the first rewarded day.
D+2 00:00 first reward exists. It is paid at the next trigger ([8] keeper, or any balance change).
monthly   [8] trigger ──► [9] assess ──► outbox: t=fee_assessed ──► allowance pull ──► outbox: t=fee_collected
daily     outbox: t=pnl_daily (revenue, cost, net; capital excluded)
```

### 4.3 HCS ledger topic and message schema v1

**Topic.**
- Created with `TopicCreateTransaction().setSubmitKey(<KMS ledger key>).setTopicMemo("restaker:ledger:v1")`, with **no admin key**.
- One public topic. Every message is one JSON line **under 1,024 bytes**, so nothing is chunked ([Hedera docs: submit a message](https://docs.hedera.com/hedera/sdks-and-apis/sdks/consensus-service/submit-a-message)).
- Amounts are tinybar, written as strings.
- `pd` is the staking period as a UTC epoch day: `staking_period.from / 86400`. For 2026-12-05 that is 20792.
- The topic ID is published in the README, in `/.well-known/restaker.json`, in the HCS-11 profile and in the UI footer.

**Common fields:** `p:"restaker"`, `v:1`, `t` (type), `id` (unique message ID, also the idempotency key), `pd`, `ts` (ISO-8601 UTC).

| `t` | Extra fields | When |
|---|---|---|
| `algo` | `algo` (for example `wf-v1.0.0`), `params` (β, δ, H, G_min, fee rate, floor, horizon), `codeHash` | On every parameter or code change |
| `snapshot` | `R`, `T` (Σ stake_rewarded, tinybar), `b`, `nodes` (count), `sha` (SHA-256 of the raw JSON), `src` (mirror provider) | Daily |
| `decision` | `c` (holder account, or a salted hash if the holder opts in), `from`, `to` (node_ids), `b` (stake), `rFrom`, `rTo`, `gainDay`, `forfeit`, `snap`, `algo` | Per proposal. If there are more than about 50 a day, one `decision_set` message carries the Merkle root of the set instead. |
| `move_executed` | `c`, `from`, `to`, `tx` (holder's transaction ID), `dec` (decision ID) | After mirror confirmation |
| `payout_trigger` | `c`, `tx`, `reason` (`pre_assessment` or `stale_365`) | Per trigger |
| `allowance` | `c`, `cap`, `state` (`granted`, `changed` or `revoked`) | When the reconciler sees a change |
| `fee_assessed` | `c`, `pdFrom`, `pdTo`, `extra` (realised extra reward), `forfeitNet`, `rate` (0.15), `fee`, `basis` (snapshot hashes) | Monthly |
| `fee_collected` | `c`, `fee`, `tx` (pull transaction ID, `is_approval`), `asm` (assessment ID) | After each pull |
| `cost` | `kind` (`hcs`, `hedera_fee`, `x402_inference`, `mirror_api`, `infra_offchain`, `registry`), `amt`, `cur`, `tx` or `inv` (invoice hash) | Per cost event, batched daily for HCS fees |
| `capital` | `amt`, `from`, `tx`, `note` | Builder funding. Excluded from P&L. |
| `pnl_daily` | `rev`, `cost`, `net`, `cumRev`, `cumCost` | Daily |

**Readability and independent checks.** HashScan's topic page lists the messages. Its rendering is still **[UNVERIFIED → V18]**. The web app's `/ledger` page replays the topic from the mirror (`/api/v1/topics/{id}/messages`) and recomputes P&L, so anyone can verify it. **Budget:** about $0.0008 per message ([Hedera fees](https://docs.hedera.com/hedera/networks/mainnet/fees)).

**Honest books.** Builder funding is tagged `capital` and kept out of revenue. The builder's own staking accounts are never clients. Fee payers are checked for funding links to the builder before their fees count as revenue. This follows the "related account" tests other entrants already use ([PaidBy README](https://github.com/DmitriyTopka/paidby); [FoolProof PROOF.md](https://github.com/Lakshmikanth-3/FoolProof/blob/main/proofs/phase-8/PROOF.md)).

### 4.4 Database tables (Postgres via drizzle-orm)

All amounts are `NUMERIC(30,0)` or `bigint` tinybar. Floats are never used.

| Table | Key columns |
|---|---|
| `periods` | `pd` PK, `from_ts`, `detected_at`, `nodestakeupdate_tx` |
| `node_snapshots` | `pd`, `page`, `raw` JSONB, `sha256`, `source` |
| `network_snapshots` | `pd`, `raw` JSONB, `sha256`, `R`, `max_total_reward`, `unreserved`, `b` |
| `nodes` | `node_id` PK, `node_account_id`, `description`, `first_seen_pd`, `last_seen_pd`, `removed_pd`, `flags` |
| `node_events` | `id`, `node_id`, `kind` (create, update, delete, absent, announcement), `source_url`, `confirmed_by`, `confirmed_at` |
| `account_scans` | `scan_id`, `account_id`, `balance`, `staked_node_id`, `decline_reward`, `stake_period_start`, `segment` |
| `clients` | `account_id` PK, `tier` (free or paid), `wallet_kind` (including Ledger), `allowance_cap`, `opt_hash_in_ledger`, `status` |
| `consents` | `account_id`, `terms_version`, `disclosure_hash`, `residency_declared`, `ip_country`, `signed_challenge`, `ts` |
| `proposals` | `id`, `pd`, `account_id`, `from_node`, `to_node`, `stake`, `r_from`, `r_to`, `gain_day`, `forfeit`, `algo`, `snapshot_sha`, `state`, `expires_at` |
| `executions` | `proposal_id`, `tx_id`, `result`, `confirmed_pd`, `path` (direct, schedule or manual) |
| `schedules` | `schedule_id`, `account_id`, `target_node`, `expiry`, `state` |
| `payout_triggers` | `account_id`, `tx_id`, `reason`, `reward_paid` |
| `fee_assessments` | `id`, `account_id`, `pd_from`, `pd_to`, `extra`, `forfeit_net`, `fee`, `basis_hashes` |
| `fee_collections` | `assessment_id`, `tx_id`, `amount`, `method` (allowance or invoice), `result` |
| `costs` | `id`, `kind`, `amount`, `currency`, `tx_id`, `invoice_hash` |
| `capital` | `id`, `amount`, `from_account`, `tx_id`, `note` |
| `llm_calls` | `id`, `purpose`, `model`, `provider`, `tokens_in`, `tokens_out`, `cost`, `x402_tx` |
| `notifications` | `id`, `account_id`, `channel`, `kind`, `sent_at`, `state` |
| `ledger_outbox` | `msg_id` PK, `payload`, `state`, `topic_seq`, `running_hash`, `submitted_tx` |
| `audit_log` | append-only record of every state change (no UPDATE or DELETE grants) |

### 4.5 Job schedule (UTC, pg-boss cron)

pg-boss makes sure only one instance runs each occurrence. With `precision: 'second'` a job fires within about 1 s of its time, and pg-boss corrects for clock skew against the database every 10 minutes ([pg-boss scheduling docs](https://github.com/timgit/pg-boss/blob/HEAD/docs/api/scheduling.md)). All crons are in UTC.

| Time (UTC) | Job | Notes |
|---|---|---|
| 00:00:20 | `detect-period` | Polls every 5 s. Alert if not found by 00:05. |
| after detect | `snapshot` → `self-check` → `scan-clients` → `allocate` → `explain` → `publish` → `notify` | One chain. Each step is idempotent per `pd`. |
| 00:30 | `reserve-monitor` | 0.0.800 balance diff, b, projected threshold date |
| 00:45 | `pnl-daily` | For the day that just ended |
| hourly at :10 | `reconcile`, `node-events` | Stake changes, schedule executions, allowance changes, node lifecycle |
| every 10 min | `health` | Mirror lag and errors, agent HBAR balance, outbox backlog, KMS reachability |
| 06:00 | `announcement-triage` | LLM suggestions go to a human queue. Nothing is automated. |
| 18:00 | `remind` | Unsigned proposals for today |
| 23:45 | `close-window` | Expires today's proposals |
| daily 12:00 | `payout-keeper` | Clients with `stake_period_start` older than 300 days |
| 1st of month 00:50 | `pre-assessment-trigger` | Realises rewards for paid clients |
| 1st of month 02:00 | `assess-fees` | Writes assessments and HCS messages |
| 1st of month 03:00 | `collect-fees` | Allowance pulls and Ledger invoices. Idempotent per (holder, month). |
| Sunday 02:00 | `crawl-accounts` | Serial crawl of accounts ≥10k HBAR with backoff |

### 4.6 External services, plan and cost

| Service | Use | Plan and cost | Status |
|---|---|---|---|
| Hgraph | Primary mirror REST and GraphQL | Developer: $50/month, 3M requests, 6 RPS, 99% uptime target. Startup: $350/month, 60 RPS ([Hgraph pricing](https://docs.hgraph.com/overview/pricing)) | Whether `node_stake` is exposed: **[UNVERIFIED → V13]** |
| Public mirror | Fallback | Free, 50 RPS per IP, no SLA ([Hedera docs](https://docs.hedera.com/hedera/core-concepts/mirror-nodes/hedera-mirror-node)) | Live |
| Validation Cloud | Optional third source | Free up to 50M CU/month ([Validation Cloud](https://www.validationcloud.io/hedera)) | No Hedera rate limits published |
| AWS KMS | Operator key and ledger key | **Cost not researched.** Get a quote in Phase 1. | Signing recipe: V11 |
| AWS hosting (ECS/Fargate, RDS Postgres, Secrets Manager, CloudWatch, S3) | Runtime | **Cost not researched.** The notes estimate a mirror poller at $5–20/month [ESTIMATE]. The choice of AWS is a design decision, because the keys live in KMS. | Quote in Phase 1 |
| Rhizo (x402) | Inference | `anthropic/claude-haiku-4.5`: $1.20 / $6.00 per million tokens. Example quote ≈ $0.0143 per request. Hard cap $2/day ([Rhizo /v1/models](https://api.rhizo.reza.dev/v1/models)) | **[UNVERIFIED → V17]** |
| Anthropic API | Inference fallback | `claude-haiku-5-5`: $0.10 / $0.50 per million tokens ([Anthropic pricing](https://platform.claude.com/docs/en/about-claude/pricing)) | Off-chain billing |
| Reown / WalletConnect project | Wallet connection | **Cost and plan not researched** | Phase 3 entry |
| HOL Registry Broker | Discoverability | Credits, about 100 per USD. Registration cost unknown ([Registry Broker OpenAPI](https://hol.org/registry/api/v1/openapi.json)) | Phase 2. Known EVM-auth issue ([#177](https://github.com/hashgraph-online/standards-sdk/issues/177)) |
| Email or notification provider | Alerts | **Not researched** | Choose in Phase 3 |
| Hedera network | Fees | CryptoUpdate $0.00022 (holder), allowance approve $0.05 (holder), CryptoTransfer $0.0001 (agent), HCS message $0.0008 (agent), ScheduleCreate $0.01 (agent), topic create $0.01 (agent), CryptoCreate $0.05 (agent) ([Hedera fees](https://docs.hedera.com/hedera/networks/mainnet/fees)) | Live |

### 4.7 Exact library versions

The pins are in Section 3.7. They come from the npm registry on 2026-12-05 ([architecture notes Q1](https://www.npmjs.com/package/@hiero-ledger/sdk)). The legacy `@hashgraph/sdk` (last published at 2.81.0) is used only inside `tools/identity`, through standards-sdk. Hedera docs tell builders to import from `@hiero-ledger/sdk` ([Hedera docs](https://docs.hedera.com/evm/integrations/oracles/pyth.md)).

---

## 5. The four phases

How each test is written. Every verification test has an ID (Vn), the exact test, a pass rule, and the fallback design if it fails. Tests run on **testnet** unless they say mainnet. Results are saved in the repository under `docs/verification/Vn.md`, with transaction IDs and screenshots. A test "passes" only with on-chain evidence. **No mocks of chain data anywhere.** Unit tests of pure functions use real stored mainnet snapshots as fixtures.

### Phase 1. Verify, then build the foundation (estimate: 2026-12-05 to 2026-12-20)

**Goal.** Prove or disprove every unverified mechanic the product depends on. Then build the parts everything else stands on: keys, the agent account, the data pipeline, the snapshot archive, the reward engine with golden tests, and the HCS ledger.

**Entry criteria.**
- An empty project folder.
- Testnet accounts from the faucet.
- A small mainnet account funded by the builder (tagged `capital`) for the mainnet reads in V9 and V10.
- HashPack, Kabila and Dropp installed.
- A Ledger device with the Hedera app (v1.9.4 is the version researched).
- An AWS account.
- A free Hgraph key.

#### Gating verification tests (run first, in this order)

| ID | What is unverified | Exact test | Pass rule | Fallback if it fails | Blocks |
|---|---|---|---|---|---|
| **V1** | Whether HashPack, Kabila and Dropp sign a dApp-sent CryptoUpdate with `staked_node_id`. HashPack's WalletConnect list does not include Account Update ([HashPack docs](https://docs.hashpack.app/dapp-developers/walletconnect)). | Build the README's AppKit setup (`HederaAdapter` + `HederaProvider`, `hedera:testnet`). For each wallet, send `AccountUpdateTransaction().setAccountId(holder).setStakedNodeId(n)` with the holder as payer and one node account ID, via `hedera_signAndExecuteTransaction`. Record: accepted, rejected or error code; a screenshot of the review screen; the mirror `GET /accounts/{id}` → `staked_node_id`. The notes estimate about 30 minutes per wallet ([wallet notes Q1](https://github.com/hashgraph/hedera-wallet-connect/blob/main/README.md)). | Per wallet: result SUCCESS, the mirror shows the new `staked_node_id` within 60 s, and the review screen shows an account update (ideally the node). | For a failing wallet: the guided manual path (Section 3.1), with mirror confirmation. If **HashPack** fails, raise it with HashPack (Section 9) and lead onboarding with Kabila plus the manual path. | Phase 3 move button for that wallet |
| **V2** | The agent-as-payer variant and the fee for extra signatures | Same transaction, but the ID comes from the agent account. The wallet signs via `hedera_signTransaction`, and the backend adds its signature and executes (README multi-sig recipe). Also submit a CryptoUpdate signed under a 2-of-2 key and read `charged_tx_fee`. This checks whether the ×9 network multiplier applies to signature extras ([simpleFeesSchedules.json](https://github.com/hiero-ledger/hiero-consensus-node/blob/51e42c3db2095235f60d9fd1e4fa6f00fc18e41f/hedera-node/configuration/mainnet/upgrade/simpleFeesSchedules.json)). | SUCCESS, and the fee is recorded | The holder pays (this is already the default) | Nothing critical |
| **V3** | Whether HashPack routes a WalletConnect CryptoUpdate to a Ledger device | Repeat V1 with a Ledger-backed HashPack account | Ledger shows "stake Hbar / Stake to: Node N", and the result is SUCCESS | Ledger users follow the manual path in HashPack's native staking screen, which supports Ledger since v6.2.0 ([HashPack blog](https://hashpack.app/post/how-to-enable-hedera-native-staking-on-your-ledger-device-with-hashpack)) | Ledger UX in Phase 3 |
| **V4** | Allowance approval through wallets, and the agent's pull | The wallet signs `AccountAllowanceApproveTransaction` (owner = holder, spender = agent, 1 HBAR) via WalletConnect. The agent pulls 0.01 HBAR with `addApprovedHbarTransfer` as payer. Check `is_approval` on the mirror. The holder then approves 0. The agent's pre-check must detect this, and no pull is attempted. | All steps SUCCESS, and the revocation is detected | Invoice model (holder-signed monthly transfer) for that wallet | Phase 2 fee engine, Phase 3 onboarding |
| **V5** | The scheduled-move "options" pattern | The agent builds `ScheduleCreateTransaction().setScheduledTransaction(AccountUpdate(holder → n)).setAdminKey(agentKey).setWaitForExpiry(true).setExpirationTime(T)` and pays. The wallet signs via `hedera_signTransaction`, and the agent executes. Create a second schedule to another node and delete it before T. About 1 hour ([wallet notes Q2](https://github.com/hiero-ledger/hiero-improvement-proposals/blob/main/HIP/hip-423.md)). | The mirror `/schedules/{id}` shows the holder's signature. The CryptoUpdate executes after T and `staked_node_id` changes. The deleted schedule never executes. The delay from T to execution is measured. The wallet renders a ScheduleCreate. | Drop the schedule path. Direct signing per move only. | Optional path in Phases 2–3 |
| **V6** | Atomic batch for onboarding (move + allowance) | SDK `BatchTransaction` with inner CryptoUpdate and CryptoApproveAllowance (payer holder, `batchKey` = agent key, `nodeAccountID 0.0.0`). The holder signs each inner body via `hedera_signTransaction`, and the agent signs and submits the outer batch. About 1–2 hours ([HIP-551](https://github.com/hiero-ledger/hiero-improvement-proposals/blob/main/HIP/hip-551.md)). | The wallet signs the bodies. The batch is SUCCESS. Inner and outer fees are recorded. | Two separate steps: move, then allowance. The UI shows "Step 1 of 2". | Optional onboarding path |
| **V7** | Whether a third party can trigger a payout with a 0-value transfer | Account X has been staked for 2+ days. Agent Y submits a CryptoTransfer `[{X,0},{Y,0}]` signed only by Y. Repeat with `[{X,0}]`. Read `staking_reward_transfers` ([RecordFinalizer.java](https://github.com/hiero-ledger/hiero-consensus-node/blob/51e42c3db2095235f60d9fd1e4fa6f00fc18e41f/hedera-node/hedera-app/src/main/java/com/hedera/node/app/workflows/handle/dispatch/RecordFinalizer.java)) | The record pays X its pending reward | Use a 1-tinybar transfer from the agent to X, as CompIt does ([CompIt](https://github.com/HappyCatProductions/compit)). Inbound transfers are already seen to trigger payouts on mainnet (Section 2.1). Run the same test with 1 tinybar to confirm. | Payout keeper, fee assessment |
| **V8** | Whether the switch day pays on the old node (the notes disagree) | Account staked to node A for 2+ days. Move it to node B at about 12:00 UTC on day D. Trigger payouts on D+1, D+2 and D+3. Compare the sum of `staking_reward_transfers` with the engine's prediction under both readings. | Day D earns nothing on either node (the code reading) | If the old node does pay for day D, set the engine's `forfeitDays` parameter to 0. Moves then cost only the fee, and the G_min rule relaxes. Publish an `algo` message. | Allocator cost model, fee netting |
| **V9** | Mainnet overrides in file 0.0.121 | Mainnet `FileContentsQuery` for 0.0.121 (a paid query of a few tinybars). Parse `staking.*`, `scheduling.whitelist`, `scheduling.maxExpirationFutureSeconds`, `atomicBatch.*` and `hooks.hooksEnabled`. | Values parsed and stored in the `network_config` record. The engine's config equals them. | If values differ from the defaults, the engine is config-driven and uses the values read. If the file cannot be read, compare `max_staking_reward_rate_per_hbar` with `floor(6849 × 6.5e17 / T)` for 3 days. | Engine constants |
| **V10** | Whether stake on removed nodes counts in T, which explains 4967 vs 5175 | Read `/network/stake` right after 2026-12-06 00:00 UTC. T(Dec 5) = `max_total_reward / max_staking_reward_rate_per_hbar`. Compare it with Σ live `stake_rewarded` at the start of Dec 5 = **8,602,426,730 HBAR**. Repeat for 3 periods ([staking notes Q1](https://mainnet-public.mirrornode.hedera.com/api/v1/network/stake)). | Decision rule: if T − Σ_live is about the removed-node rewarded stake (≥339M), removed stake counts. If T ≈ Σ_live, it does not. | Until the rule gives a clear answer on 3 days running, gains and fees use only the **published** R (conservative). | R projection; the systemic-effect statement |
| **V11** | KMS signatures accepted by Hedera | (a) Ed25519: KMS `ECC_NIST_EDWARDS25519`, `ED25519_SHA_512`, `RAW`. (b) ECDSA: keccak256 → `DIGEST` + `ECDSA_SHA_256` → DER-decode → low-s → r‖s. For each, verify the signature over fixed bytes with the SDK's `PublicKey.verify`. Then sign testnet CryptoTransfer, TopicCreate and ConsensusSubmitMessage via `setOperatorWith`. (c) Negative control: the tutorial recipe (RAW + SHA-256, DER returned) must be rejected ([architecture notes Q5](https://docs.hedera.com/native/tutorials/advanced/hsm-signing/aws-kms)). | (a) or (b) passes both the local check and the testnet transactions, and (c) fails as predicted | If Ed25519 fails, use the ECDSA recipe. If both fail, test the GCP KMS variant (its algorithms are unverified). If all fail, **stop**: no plaintext production key is allowed. | Mainnet agent account, HCS ledger |
| **V12** | SDK version conflicts | Create the workspace with the Section 3.7 pins. Run a clean install without `--legacy-peer-deps`, or with documented overrides. Build `apps/web`. Build move bytes in `apps/api` (SDK 2.90.1), send base64 to the web app (SDK 2.79.0) and run V1 with those bytes. | Clean install, all builds pass, and the wallet executes backend-built bytes | The web app builds the transaction itself with SDK 2.79.0 from a server-signed JSON spec. Objects still never cross packages. | All of Phases 2–3 |
| **V13** | Data provider capabilities and limits | (a) With an Hgraph key, introspect the GraphQL schema for `node_stake` and for an aggregate of accounts by `staked_node_id`. (b) A controlled ramp on the public mirror up to 50 RPS for 10 s, with backoff, logging status codes and `Retry-After`. (c) A regression check that `balance=false` breaks the balance filter. | (a) Answered yes or no, with field names. (b) The 429 threshold is recorded. | If `node_stake` is not exposed, seed back-tests with the rate-oracle method plus the own archive. If no per-node aggregate exists, keep the intraday blind spot and rely on β and the volatility flag. | Back-tests, failover tuning |
| **V14** | Whether a local network can run fast staking periods for the economics tests | `@hashgraph/hedera-local` 2.40.2. FileUpdate 0.0.121 with `staking.periodMins=1`, `staking.startThreshold=0` and a low `staking.maxStake`. Fund 0.0.800. Stake 3 accounts to 2 nodes so one node goes over its cap. Read `/network/nodes` each minute ([architecture notes Q7](https://github.com/hiero-ledger/hiero-local-node)). | Capped and uncapped rates, the switch-period forfeit and payouts match the engine exactly over 30+ short periods | Try Solo 0.92.0. If neither works, the economics are validated only by golden replays of mainnet snapshots plus testnet functional tests. Record the reduced coverage as a known gap. | Economics tests in Phase 2 |

**Measurement M1 (not gating).** Each day at 00:30 UTC for 7 days, record the 0.0.800 balance, the unreserved balance and the paid rewards. This gives net drain and inflow, and settles the base-versus-stress runway in Section 2.5 ([staking notes Q5 gaps](https://mainnet-public.mirrornode.hedera.com/api/v1/accounts/0.0.800)).

#### Tasks by component

**A. Project and governance**
1. Create the workspace layout (Section 3.7). Turn on strict TypeScript, ESLint, and a CI pipeline that runs typecheck, lint, unit tests, golden tests and the pin check.
2. Write one architecture decision record (ADR) per decision in Section 3.
3. Run the name checks (Section 3.9) and record the decision.
4. Engage counsel for the US, the EU and Nigeria. Send the Section 9 questions. **This is on the critical path.**
5. Get cost quotes for AWS KMS, hosting, object storage and a Reown project. These fill the "not researched" cells in Sections 4.6 and 7.

**B. Verification harness**
1. Testnet accounts, a funded agent test account, and the spike dApp from V1. It is kept as the permanent end-to-end harness, not thrown away.
2. One script per test (V1–V14), writing evidence to `docs/verification/`.

**C. Keys and the agent account**
1. Create the KMS keys after V11: the operator key and the ledger submit key. Generate the recovery key offline and store it in two physically separate places.
2. Testnet agent account first. Then the mainnet agent account (`CryptoCreate`, about $0.05) with the KeyList 1-of-2 key. Fund it from the builder and log the funding as `capital`.
3. IAM role limited to `kms:Sign` and `kms:GetPublicKey`. Turn on CloudTrail.

**D. Data pipeline and archive**
1. Mirror client with Hgraph as primary and the public mirror as fallback. It follows pagination to the end, retries with backoff, and checks staleness.
2. Period detector and snapshotter (Section 3.4). Content-addressed storage in Postgres and S3.
3. Archive integrity job: no missing `pd`, hashes re-verified daily.
4. Back-fill: rebuild node rates for the last 365 days with the method chosen in V13.

**E. Reward engine (`packages/core`)**
1. `networkRate(T, unreserved, config)` with b(2−b), rounding down at 8 digits.
2. `nodeRate(R, S, maxStake)` = `min(R, floor(R × maxStake / S))`, with 0 for a removed node.
3. Whole-HBAR stake, the `rewardFor` window, the 365-day clamp and the switch-day forfeit (the `forfeitDays` parameter comes from V8).
4. `projectAfterMoves(snapshot, moves)` for crowding.
5. `extraReward(series)` for the fee basis.
6. A read-only checker (account ID → segment, current rate, loss per year), used as the engine's acceptance tool. Phase 3 reuses it.

**F. HCS ledger bootstrap**
1. Create the mainnet ledger topic (submit key in KMS, no admin key, memo `restaker:ledger:v1`). Topic creation costs about $0.01.
2. Build the outbox writer, idempotent on `id`.
3. Write `algo`, `capital`, `snapshot` and `cost` messages from the first day.

**G. Observability baseline.** pino logs, OpenTelemetry, and alerts for: a missed period, mirror errors, low agent balance, and outbox backlog.

**H. Hackathon side task. Time-boxed. Freeze by 2026-12-06 15:00 UTC, two hours before the 17:00 UTC deadline.**
1. Submit only real artefacts:
   - the mainnet agent account (if V11 has passed);
   - the HCS topic with real `capital`, `cost` and `snapshot` messages;
   - the V1, V9 and V10 evidence available by then;
   - the read-only checker running on live mainnet data, if task E6 is ready;
   - a README with setup, architecture and the economic model from this plan;
   - a short video.
2. State plainly that **no fee revenue exists yet**, and explain why. A move forfeits day D. Rewards accrue from D+1 and are paid only on a trigger after D+2 00:00 UTC. The success fee is assessed monthly.
3. Do **not** create fee-paying "users" funded by the builder. Entrants and judges check related accounts ([PaidBy README](https://github.com/DmitriyTopka/paidby)).
4. This task must not delay the gating tests. If it conflicts with them, the gating tests win.
5. Ask Hedera (Section 9) whether ledger activity after the deadline counts.

#### Deliverables
- `docs/verification/V1..V14.md` with a decision for each test, and the M1 dataset.
- The workspace with CI.
- KMS keys and the mainnet agent account.
- The live HCS ledger topic.
- The data pipeline and an archive with at least 7 consecutive daily snapshots.
- `packages/core` reward engine with golden tests.
- The read-only checker.
- Name decision, counsel engagement letter and cost quotes.

#### Test plan
- **Golden tests on real stored mainnet snapshots.**
  - For every node and every archived day D: `nodeRate(R_published(D), S_j(start D), 450M)` must equal `reward_rate_start_j` in snapshot D+1, **exactly as an integer**. Check from the notes: 4967 × 450 / 930.66 → 2401 ✓; 4967 × 450 / 506.51 → 4413 projected against 4417 reported, where the difference comes from the stake changing between periods ([staking notes Q1/Q5](https://mainnet-public.mirrornode.hedera.com/api/v1/network/nodes?limit=25)).
  - `networkRate` must reproduce `max_staking_reward_rate_per_hbar` once V10 fixes the definition of T.
  - For at least 5 real accounts that claim daily (for example 0.0.10928850, 18,983.56 HBAR on about 790.67M), Σ rate × whole-HBAR stake must equal the `/rewards` payout within whole-HBAR rounding ([rewards 0.0.10928850](https://mainnet-public.mirrornode.hedera.com/api/v1/accounts/0.0.10928850/rewards?limit=100)).
- **Testnet end-to-end:** V1–V8 and V11, then a nightly job: create an account, stake it, approve a 1-HBAR allowance, pull 0.01 HBAR, write HCS, verify everything on the mirror.
- **Local network (V14):** short-period economics, if V14 passes.
- **Property tests** on pure functions: rates never exceed R, rates are monotone in S, and the allocator never breaks a capacity limit.

#### Security checks
- No private key on disk or in environment variables. CI scans for secrets.
- The KMS IAM policy is reviewed. CloudTrail logs every signature.
- The recovery key is generated offline and never typed on a networked machine.
- The ledger topic has no admin key. Confirm on the mirror.
- Dependency pins and lockfile are committed. An audit runs in CI.

#### Exit criteria (measurable)
1. V1–V14 each have a recorded result, transaction IDs and a chosen design (the pass design or its fallback).
2. ≥7 consecutive daily snapshots are archived with zero gaps, and every hash is anchored on HCS.
3. Golden node-rate test: 100% integer match on every node-day archived.
4. Payout reproduction within rounding for ≥5 accounts.
5. The mainnet agent account signs through KMS. The ledger topic has ≥7 `snapshot` messages.
6. CI is green on main.
7. Counsel is engaged. The name is decided. Cost quotes are recorded.

#### Risks and mitigations

| Risk | Mitigation |
|---|---|
| HashPack refuses CryptoUpdate over WalletConnect (V1) | Guided manual path plus mirror confirmation. Lead with Kabila. Raise the issue with HashPack. |
| Testnet cannot show economics (all nodes ~4× over cap) | Local network (V14) plus golden replays of mainnet |
| The hackathon side task eats Phase 1 time | Hard freeze at 15:00 UTC on Dec 6. Gating tests have priority. |
| KMS recipe errors | Negative control in V11. Ed25519 default. |
| Mirror outage during the 00:00 window | Failover, retries, and an alert by 00:05. Snapshots can be fetched late, because the values stay fixed all day. |

### Phase 2. The agent core (estimate: 2026-12-21 to 2027-01-17)

**Goal.** Run the full deterministic agent every day on mainnet in **shadow mode**. In shadow mode it scans all segments, allocates, publishes proposals and assessments to HCS, and checks its own predictions against the next snapshot. It moves no money on mainnet. On testnet, it also prepares and reconciles moves, triggers payouts and runs the fee engine end to end. The agent's identity is registered.

**Entry criteria.**
- Phase 1 exit criteria are met.
- The design is fixed for signing (V1–V3), fees (V4), schedules (V5), batches (V6), payout triggers (V7), forfeit (V8), config (V9), the definition of T (V10) and keys (V11).

#### Gating verification tests

| ID | Unverified | Exact test | Pass rule | Fallback |
|---|---|---|---|---|
| **V15** | How and when node_ids 2, 3, 8, 13, 14, 16, 23, 24, 27, 28 and 29 were removed, and whether any on-chain signal comes before a removal. No `NODEDELETE` exists on mainnet ([mirror NODECREATE](https://mainnet-public.mirrornode.hedera.com/api/v1/transactions?transactiontype=NODECREATE&order=desc)). | Pull the history of FileUpdate and FileAppend transactions on address-book files 0.0.101 and 0.0.102, and the upgrade release notes. Find each removal date and check what was visible on chain beforehand ([staking notes Q2 gaps](https://docs.hedera.com/hedera/core-concepts/staking/staking)). | A dated removal history, and either a confirmed early signal or a confirmed "no early signal" | The removal signal is "node_id absent from today's snapshot", plus human-confirmed announcements. Clients on a node flagged as leaving are told to move at once. |
| **V16** | Whether HCS-14 / HCS-11 / HOL registration works for an Ed25519 Hedera account. Issue #177 says the Registry Broker challenge is unusable for EVM ledger authentication ([#177](https://github.com/hashgraph-online/standards-sdk/issues/177)). | In `tools/identity`: `HCS14Client.createUaid` with `nativeId = hedera:mainnet:<agent>`, an HCS-11 profile, and `registerAgent` on the Registry Broker. Record the credits spent. | The UAID resolves, the profile topic is readable, the registry entry is listed, and the cost is logged as `cost` | Publish the HCS-11 profile and `/.well-known/restaker.json` only, and skip the broker. ERC-8004 is out: there is no mainnet registry. |
| **V18** | How HashScan renders the ledger JSON (architecture notes Q6, gap) | Post one message of each type to a testnet topic. Open it on HashScan. Screenshot. | Messages are readable as text and not chunked | Make the `/ledger` replay page the primary human view. HashScan stays the proof of record. |

**Measurement M2.** Crawl accounts from 1k to 10k HBAR once. This sizes the free-tier audience below the crawl threshold of the notes ([market notes Q2 gaps](https://mainnet-public.mirrornode.hedera.com/api/v1/accounts?account.balance=gte:100000000000000&limit=100&balance=true)).

#### Tasks by component

**A. Opportunity scanner**
1. Segment rules:
   - **removed**: `staked_node_id` not in today's snapshot, and decline_reward is false;
   - **over-cap**: node `stake_rewarded > max_stake`;
   - **stale**: `stake_period_start` older than 300 days on a live node;
   - **watch**: node fill ≥ 1 − β.
2. Per account: current rate, loss per day and per year, the forfeit, and break-even days.
3. Treat the mirror `pending_reward` on removed nodes as 0. It is phantom ([staking notes Q2](https://mainnet-public.mirrornode.hedera.com/api/v1/accounts/0.0.10223690/rewards)).
4. Weekly crawl and aggregate segment statistics, published as public numbers. There is no outreach to individual prospects.

**B. Allocator `wf-v1`**
1. Implement Section 3.3 with parameters stored in config. Publish them as an `algo` message.
2. Back-test harness: replay every archived and back-filled day.
   - Simulate cohorts drawn from real crawl balances.
   - Measure realised uplift against staying put, buffer breaches, the share of moves that were later reversed, and the network-level reduction of over-cap stake.
   - Tune β, δ and G_min. Record the tuning in an ADR.

**C. Move preparation (`apps/api`)**
1. `POST /proposals/{id}/tx` returns fresh base64 bytes: holder as payer, one node, staking field only, transaction memo `restaker:move:<id>`, valid for 120 s.
2. Before building, re-check that the target is eligible and has room against the latest snapshot plus Restaker's own committed moves for today.
3. Schedule-option builder if V5 passed. Batch builder if V6 passed.
4. Refuse to build after 23:45 UTC.

**D. Reconciler.** Runs hourly.
1. Confirm the result and `staked_node_id`.
2. Detect moves made outside Restaker and record them as `path = manual`.
3. Expire proposals.
4. Emit `move_executed`.

**E. Payout keeper.** Uses the trigger method from V7.
1. Pre-assessment triggers for paid clients.
2. 365-day protection for every client: trigger when `stake_period_start` is older than 300 days.
3. Every trigger's cost goes to the cost tracker.

**F. Fee engine**
1. Assessment per Section 3.2. The basis comes only from archived snapshots and mirror balance history. Each assessment stores the snapshot hashes it used.
2. Floor check, 12-month horizon, and netting of the forfeited day.
3. Allowance pre-check, then pull, then `fee_collected`.
4. Ledger invoice flow.
5. Spend-limit policy: at most 1 pull per holder per 30 days, never above the assessed amount, never above the remaining allowance.
6. Idempotency per (holder, month).
7. **Mainnet runs in shadow mode** (assess and publish, no pull) until the Phase 4 legal gate. Testnet runs real pulls.

**G. HCS ledger, full schema.** All message types in Section 4.3, `decision_set` Merkle roots, `pnl_daily`, and the cost tracker. Real HCS fees are read back from the mirror's `charged_tx_fee`.

**H. Agent identity and discoverability.** Per V16: HCS-11 profile, HCS-14 UAID, HOL registry entry and `/.well-known/restaker.json` (agent account, ledger topic, algorithm version, terms URL). **No UCP profile.** UCP fits only a concrete checkout product, and the success fee is not one ([tutorial-ucp-hedera](https://github.com/hedera-dev/tutorial-ucp-hedera)). **No ERC-8004 claim on mainnet**, because no registry exists there ([hedera-dev/erc-8004-contracts](https://github.com/hedera-dev/erc-8004-contracts)).

**I. Node-event watcher and reserve monitor.** Watch NODECREATE, NODEUPDATE and NODEDELETE, address-book changes and node absence. Compute 0.0.800 b and the projected threshold date daily (base and stress, Section 2.5).

**J. Operator console.** A minimal internal admin tool with three functions:
1. confirm or reject "leaving" flags;
2. a global kill switch for proposals and for fee pulls;
3. a view of the outbox and alerts.

#### Deliverables
- The agent running daily on mainnet in shadow mode.
- The full HCS ledger and the back-test report.
- The move API.
- The reconciler, payout keeper and fee engine, all proven on testnet.
- The identity record.
- The operator console.

#### Test plan
- **Golden allocator tests on stored mainnet snapshots.** Example from the 2026-12-05 snapshot:
  - Every removed-node client gets a target.
  - No target ends above `max_stake × (1 − β)`.
  - No target is a node flagged for volatility.
  - 0.0.8's and 0.0.34's surplus movers stop once the projected source rate is within δ of R.
- **Shadow-mode check on mainnet, daily for ≥14 days.** For each proposal, compare the predicted target rate with the target's actual `reward_rate_start` in the next snapshot. Count buffer breaches.
- **Testnet end-to-end:** propose → bytes → wallet sign → reconcile → trigger → assess → pull → HCS, nightly.
- **Local network (if V14 passed).** Put 3 clients on an over-cap node, run the allocator, and check that the realised short-period rates equal the projections, including the source node's rate rising as clients leave.

#### Security checks
- All API inputs validated with zod. Account IDs are in `0.0.x` form only. Aliases are rejected, which also matches v0.79 allowance rules ([Hedera release notes](https://docs.hedera.com/learn/release-notes/services.md)).
- Fee pulls are only possible through the spend-limit code path. A unit test proves no path can pull more than the assessed amount.
- The database role for `audit_log` is insert-only. `ledger_outbox` is never edited after submission.
- The kill switch is tested.

#### Exit criteria (measurable)
1. ≥14 consecutive mainnet days with the snapshot, proposals and `pnl_daily` published by 00:15 UTC.
2. 100% integer match between predicted and actual target rates, for every target that stayed below its cap. Every breach is explained by a logged third-party flow.
3. Testnet fee cycle: 100% of assessments equal an independent recomputation from HCS plus the mirror. 100% of pulls succeed or are skipped correctly by the pre-check.
4. V15, V16 and V18 resolved. Identity published.
5. The back-test report is published, and parameters are fixed in an `algo` message.

#### Risks and mitigations

| Risk | Mitigation |
|---|---|
| The 0.0.23 cluster moves and the over-cap gap closes | The engine charges only the realised gap, so fees fall to 0 automatically. The removed-node segment does not depend on it. |
| Intraday flows push a target over its cap after the snapshot | β, the volatility flag, at most 50% of capacity per period, spreading across nodes, and monitoring |
| No early removal signal (V15) | React the same day. Clients on a node that vanishes lose its pending rewards whatever Restaker does. Keeping payouts recent limits that loss. |
| HOL registration blocked | HCS-11 profile plus `/.well-known` only |
| Holiday period slows external answers | Send wallet, Hedera and counsel questions in Phase 1 week 1 |

### Phase 3. The user product (estimate: 2027-01-18 to 2027-02-14)

**Goal.** Holders can check an account, understand the loss, move with one wallet signature, opt into the paid tier, and watch their real gains against the counterfactual. Explanations, notifications and support are in place. The phase ends with a **closed mainnet beta with real outside holders and no fees**.

**Entry criteria.**
- Phase 2 exit criteria are met.
- Wallet results from V1–V4 decide which flows each wallet gets.
- A Reown project exists.
- The notification provider is chosen.

#### Gating verification tests

| ID | Unverified | Exact test | Pass rule | Fallback |
|---|---|---|---|---|
| **V17** | Rhizo x402 inference: how the upfront `exact` price maps to tokens, whether refunds exist, and uptime ([architecture notes Q4](https://api.blocky402.com/discovery/resources?limit=100)) | From the mainnet agent account, using `@x402/fetch` + `@x402/hedera` 2.33.0, make 20 paid `/v1/chat/completions` calls with `anthropic/claude-haiku-4.5` and real explanation prompts. Record the quote, the settled HBAR transfer, tokens used, latency and errors. | All 20 settle. Responses are valid JSON. The paid amount is ≤ the quote. Each transfer to 0.0.10976418 is visible on the mirror. | Direct Anthropic API (`claude-haiku-5-5`), logged as an off-chain cost. If both are down, template text. |
| **V19** | What HashPack and Kabila staking screens show today: APR, fullness, a default node (wallet notes Q4: HashPack's help page returned HTTP 403) | Install both. Open the staking flow. Screenshot the node list. | Recorded | No fallback needed. The result sets the positioning: if wallets already show fullness, Restaker leads with monitoring and removed-node alerts. |
| **V20** | The full flow on **mainnet** with real wallets | The builder's own small mainnet account (tagged `capital`, never a client): connect → sign in → move → allowance approve 1 HBAR → reconcile → revoke, in each supported wallet | All SUCCESS on mainnet. Mirror-confirmed. | Per-wallet fallbacks from V1–V4 |

#### Tasks by component

**A. Public pages (server-rendered, no wallet)**
1. **Node health.** All live nodes by node_id and account ID: rate, rewarded stake, fill, room and flags. Removed node_ids are listed with their stake. This is the free, equally accessible general notice.
2. **Checker.** Paste an account ID and see:
   - the segment;
   - the current rate;
   - the loss per day and per year;
   - the eligible target nodes;
   - the switch-day cost;
   - break-even days.
3. **Ledger replay** (`/ledger`). Reads the HCS topic from the mirror and recomputes P&L in the browser.
4. **Method page.** The algorithm, its parameters and the fee formula.

**B. Wallet connection**
1. AppKit 1.8.24 with the native `HederaAdapter` and `HederaProvider` ([hedera-wallet-connect README](https://github.com/hashgraph/hedera-wallet-connect/blob/main/README.md)).
2. Sign-in by a wallet-signed challenge (`hedera_signMessage` is in the library's method enum; [methods.ts](https://github.com/hashgraph/hedera-wallet-connect/blob/main/src/lib/shared/methods.ts)).
3. A "Is this account secured by a Ledger?" question, plus detection of wallet errors, to route Ledger users.

**C. Onboarding flow**
1. **Check.** The checker result for the connected account.
2. **Consent.** Disclosures, terms version, residency declaration, IP check, and the geo gate (Section 3.8). The consent record is hashed and stored.
3. **Move.** Direct signature by default. Schedule options if V5 passed. The guided manual path if the wallet failed V1.
4. **Allowance** (paid tier only, wallet must have passed V4, not Ledger). The amount equals the 12-month projected fee, with the math shown. Ledger users see the invoice terms instead.
5. **Confirmation.** Shown only after the reconciler sees the change on the mirror.

**D. Dashboard**
1. A per-period chart of the actual rate against the counterfactual (the old node's published rate, from the archive).
2. Realised extra reward, the forfeited day, fees assessed and collected (each linked to HCS and HashScan), the remaining allowance, and a one-click revoke (approve 0).

**E. Notifications.** In-app and email, for:
- a new proposal;
- the holder's node going over its cap or disappearing;
- 365-day risk;
- a fee assessed;
- an allowance that is low or revoked;
- a reminder for unsigned proposals at 18:00 UTC.

Notifications go only to holders who have opted in.

**F. LLM explanations and Q&A** (Section 3.5)
1. A prompt with only the decision JSON as context.
2. Output schema: `{summary, steps[], numbersUsed[]}`. A validator rejects any number not present in the decision JSON.
3. Q&A only after a signed challenge, with a per-account daily budget and the global $2/day cap.
4. Rendered as plain text, never as HTML.
5. **Eval:** 50 real proposals from the archive. Check numeric faithfulness and readability. Compare `claude-haiku-4.5` with one cheaper Rhizo model, because the notes have no quality eval (architecture notes Q4, gap).
6. Announcement triage feeds the operator console.

**G. Support**
1. FAQ covering: why the switch day earns nothing, why rates can fall (0.0.800), how the fee is computed, and how to revoke.
2. One contact channel and a ticket runbook.
3. A status page fed by the health job.

**H. Closed beta.** Invite holders from public community channels (Phase 4 messaging, early). Free tier only: real moves, no fees. Fee assessments run in shadow mode for beta users, so the first real fee cycle can be checked in Phase 4.

#### Deliverables
- Live public pages on mainnet data.
- The wallet onboarding flow.
- The dashboard, notifications, LLM explainer with its eval report, and support pages.
- A running closed beta.

#### Test plan
- **Golden UI numbers.** Every number on the checker and dashboard equals the engine output for the same stored snapshot. This is an automated comparison against the archive.
- **Testnet end-to-end per wallet** (scripted runs, recorded), plus V20 on mainnet.
- **LLM eval** as above.
- **Geo-gate tests:** a declared or detected excluded jurisdiction cannot reach the paid tier or personalised proposals.

#### Security checks
- Content Security Policy and no inline scripts. Check whether Reown lets a project ID be restricted to given domains (not researched), and turn it on if it does.
- No secrets in the browser. The API returns only bytes for the authenticated holder's own account.
- Rate limits per IP on public endpoints. Signed challenges on personal endpoints.
- LLM output is escaped and never reaches transaction parameters (automated test).
- Dependency audit. Web pins checked (2.79.0 / 1.8.24).

#### Exit criteria (measurable)
1. V17, V19 and V20 resolved.
2. The onboarding flow completes on mainnet in at least 2 wallets, or through the documented manual path.
3. Beta: real outside holders (target ≥10 [ESTIMATE]) have completed a mirror-confirmed move, and 0 dashboard numbers differ from recomputation.
4. LLM eval: 100% numeric faithfulness and no failed render-safety tests.
5. Notifications delivered with a measured success rate. Support runbook written.

#### Risks and mitigations

| Risk | Mitigation |
|---|---|
| A wallet update breaks signing | Nightly testnet run per wallet. Manual path always available. |
| Holders do not trust a third-party dApp | Open method page, public HCS ledger, no custody, and a one-click revoke |
| Rhizo unavailable | Fallback chain. The LLM is non-critical. |
| Beta recruitment is slow (holders are anonymous on chain) | The public checker and node-health page as content. Recruitment starts in Phase 3 week 1. |

### Phase 4. Production launch and operations (estimate: 2027-02-15 to 2027-03-28)

**Goal.**
- Turn on the paid tier where counsel allows it.
- Pass an independent security review.
- Run one complete real fee cycle.
- Launch publicly with monitoring, runbooks and an acquisition plan.
- Measure results.

**Entry criteria.**
- Phase 3 exit criteria are met.
- The beta has at least 30 days of post-move history, so the first assessment covers a full month.

#### Gating checks (before fees or the public launch)

| ID | Check | Pass rule | Fallback |
|---|---|---|---|
| **L1** | Written legal opinions for the US, the EU and Nigeria on the paid tier, the free checker, geo-gating and the terms (questions in Section 9) | The opinion permits the paid tier in at least one jurisdiction and lists the conditions | Free tier only. Keep the success-fee code dark. Pursue B2B (custodian data feed) and grants. Geo-gates follow the opinions. |
| **L2** | Independent security review: KMS signer, transaction builders, fee engine and allowance pulls, API authentication, web wallet flow, HCS writer | No open critical or high findings | Fix and re-review. Launch waits. |
| **L3** | First real fee cycle with consenting beta users in permitted jurisdictions | 100% of assessments match an independent recomputation from HCS and the mirror. Pulls succeed or are cleanly skipped. Every `fee_collected` links to an `is_approval` transfer. | Fix, refund any wrong pull with a transfer plus an HCS `correction` message, and repeat next month |

`correction` is added to the schema as `{t:"correction", ref:<message id>, reason, refundTx}`.

#### Tasks by component

**A. Legal and terms**
1. Terms of service, privacy policy and disclosures (Section 3.8 list). Terms versions are hashed into consents.
2. Geo-gating exactly as the opinions require. The IP provider is chosen and tested.
3. A record of each regulator position relied on.

**B. Security**
1. The L2 review, fixes and re-test.
2. Key rotation drill on testnet, then mainnet: use the recovery key to change the operator key with CryptoUpdate (the new key must also sign, per [CryptoUpdateHandler.java](https://github.com/hiero-ledger/hiero-consensus-node/blob/51e42c3db2095235f60d9fd1e4fa6f00fc18e41f/hedera-node/hedera-token-service-impl/src/main/java/com/hedera/node/app/service/token/impl/handlers/CryptoUpdateHandler.java)), and confirm the account ID is unchanged.
3. Backups of Postgres and S3, with a restore drill.

**C. Monitoring and alerting.** On-call alerts for:
- no new period by 00:05;
- mirror lag over 30 s, or a 5xx or 429 rate;
- agent HBAR balance below 14 days of spend;
- predicted rate not equal to the reported rate (formula drift means a network property changed: freeze proposals and re-run V9);
- NODECREATE, NODEUPDATE, NODEDELETE or node absence;
- an allowance revoked or below the next fee;
- HCS outbox backlog;
- the 0.0.800 unreserved balance crossing 85M;
- the LLM cap hit;
- KMS errors.

This list follows the architecture notes (architecture notes Q7).

**D. Incident runbooks**

| Incident | First actions |
|---|---|
| Mirror outage | Fail over. Snapshot values stay fixed for the day, so publish late rather than wrong. |
| Formula drift | Kill switch on proposals. Re-read 0.0.121 (V9). Fix config. Publish an `algo` message. |
| Node removal | Alert affected clients at once. Pending rewards on that node are already lost. Propose moves the same day. |
| Node "leaving" announcement (human-confirmed) | Trigger payouts for clients on that node, then propose moves |
| Suspected key compromise | Kill switch. Rotate the operator key with the recovery key. Tell clients. Audit CloudTrail. |
| Wrong fee pulled | Refund transfer plus a `correction` message. Root cause analysis. |
| Wallet regression | Switch that wallet to the manual path. Notify users. |
| 0.0.800 crosses the threshold | Update projections and dashboard copy. Notify paid clients that all rates are falling network-wide. |
| 0.0.23 cluster moves | No action needed: realised-gap fees fall to 0. Update the public stats. |

**E. Launch**
1. Switch fees on only in permitted jurisdictions.
2. Publish the method page, the algorithm version, the ledger topic and the agent account.
3. Public announcement.

**F. Customer acquisition**
- **Removed-node segment (2,968 accounts, 339.16M HBAR).** Content built around the free checker ("Is your node still alive?"), posted on X, r/Hedera and the Hedera Discord. The market notes see this as the realistic channel for anonymous holders (market notes Q5, inference). No on-chain memo outreach (Section 3.8).
- **Over-cap segment.** The same checker content for 0.0.23 (569 accounts gaining >$10/yr) and 0.0.8 (463).
- **The 0.0.23 cluster.** Approach Chainlink Labs and the Hedera Council, who have a network-health interest. Offer a split-account plan to the cluster's operator through the node operator. This is B2B and slow, and the owner is unidentified (market notes Q1/Q5). Chainlink Labs has been a Council member since 2021 ([Hedera blog](https://hedera.com/blog/chainlink-labs-furthers-enterprise-focus-joins-hedera-governing-council)).
- **Wallets.** The HashPack dApp-browser form, once it is clear whether WalletConnect dApps qualify ([HashPack docs](https://docs.hashpack.app/dapp-developers/dapp-browser)). Kabila. A free node-health API for wallets. Note that a wallet could commoditise the product by adding a "full node" badge itself.
- **Custodians.** A B2B node-selection feed (Copper, Anchorage, BitGo, Hex Trust, Archax). Pricing is not researched.
- **Grants.** The HBAR Foundation milestone-based funding ([HBAR Foundation](https://hbarfoundation.org)).

**G. Discoverability.** Final README, HCS-11 profile, HOL entry and `/.well-known/restaker.json`. The production README replaces the hackathon README from Phase 1 (task H).

**H. Post-launch metrics (weekly dashboard, verified from HCS and the mirror)**
- Clients by segment and tier.
- HBAR moved.
- Realised extra reward.
- Fees assessed, collected, and the collection rate.
- Allowance revocations (monthly churn).
- Proposal acceptance and time to sign.
- Buffer breaches.
- Cost per client and net P&L.
- **Network health:** total over-cap excess HBAR and removed-node stake over time.

The hedera-skills rubric scores churn below 5% and growth above 20% month over month at the top of its "Validation" scale ([validate-submission rubric](https://github.com/hedera-dev/hedera-skills/blob/main/plugins/hackathon-helper/skills/validate-submission/SKILL.md)). Restaker uses those as stretch targets, not promises.

#### Where the hackathon submission sits

The submission happened in **Phase 1, task H** (2026-12-06, before 17:00 UTC), because the deadline falls there. Phase 4 contains the production versions of the same artefacts: the public ledger page, the identity, the README and real fee revenue. If Hedera confirms that ledger activity after the deadline counts for judging (Section 9), the live ledger link is the update. No phase was shortened for it.

#### Deliverables
- Legal opinions, terms and geo-gates.
- Security review report with fixes.
- Monitoring, runbooks and an on-call rota.
- The completed first fee cycle.
- The public launch.
- The acquisition plan in execution.
- The metrics dashboard.

#### Test plan
- **Production smoke test daily.** The pipeline publishes `snapshot` and `pnl_daily`, and the golden self-check passes.
- **Fee cycle reconciliation (L3)** each month.
- **Disaster drills:** mirror failover, key rotation, database restore.
- **Testnet nightly end-to-end** continues for every supported wallet.

#### Security checks
- L2 closed.
- Quarterly key-rotation drill.
- Least-privilege review of IAM and the database.
- Monitoring that alerts on any unexpected outgoing agent transfer (anything that is not a fee refund, HCS, trigger or x402 payment).

#### Exit criteria (measurable, 30 days after launch)
1. 100% of periods have `snapshot` and `pnl_daily` on HCS, and ≥99% are published by 00:15 UTC.
2. 0 unresolved critical incidents.
3. 100% fee reconciliation.
4. Every legal condition is implemented and tested.
5. The metrics dashboard is live, with the first monthly report published.

#### Risks and mitigations

| Risk | Mitigation |
|---|---|
| Counsel says no paid tier anywhere | Free tier plus B2B plus grants. The code stays ready. |
| The market is too small to cover costs | Fixed costs are kept minimal (Section 7). Expand to "node removal insurance" alerts for all holders, and B2B. |
| A wallet ships a "full node" badge | Lead with monitoring, removed-node alerts, the 365-day keeper and verified history |
| Hedera changes removed-node handling (#25701) | Section 8 |

---

## 6. Timeline and critical path

The notes give effort figures only for some tests: V1 about 30 minutes per wallet, V5 about 1 hour, V6 about 1–2 hours (wallet notes Q1–Q3). Every other duration below is an **[ESTIMATE]**. Calendar limits from the protocol are firm:
- a move earns from D+1;
- a payout test needs 2+ staked days;
- golden tests need daily snapshots, which arrive one per day;
- the first fee assessment needs a full month after the move.

| Phase | Dates [ESTIMATE] | Duration | What sets the length |
|---|---|---|---|
| 1. Verify and build the foundation | 2026-12-05 → 2026-12-20 | about 2 weeks | Calendar-bound: ≥7 daily snapshots, V7 (2 staked days), V8 (2 staked days + 3 periods), V10 (3 periods), M1 (7 days). The gating tests themselves take hours each. |
| 2. Agent core | 2026-12-21 → 2027-01-17 | about 4 weeks | ≥14 days of mainnet shadow mode. Engineering of scanner, allocator, fee engine and identity. The holiday period slows outside answers. |
| 3. User product | 2027-01-18 → 2027-02-14 | about 4 weeks | Web app and onboarding. **Beta moves must start by about 2027-02-01**, so February is a full fee month. |
| 4. Launch and operations | 2027-02-15 → 2027-03-28 | about 6 weeks | L3 needs the 2027-03-01 assessment of February. L1 (counsel) is the biggest unknown. |
| Public launch | about late March 2027 | — | Only if L1, L2 and L3 have passed |

**Critical path.**
1. V1 + V12 (wallet signing and dependencies)
2. Move API (Phase 2)
3. Onboarding (Phase 3)
4. First beta moves by about 2027-02-01
5. February accrues
6. 2027-03-01 assessment and L3
7. Launch

**A second, parallel critical path is counsel (L1).** It starts in Phase 1 week 1 because its duration is unknown. The security review (L2) must be booked during Phase 3 so that it runs in early Phase 4.

**External dates that fall inside the plan.** The 0.0.800 threshold is crossed at about **2027-01-23 in the base case** or **2027-01-03 in the stress case** (Section 2.5) [COMPUTED]. Both are before launch, so the launch economics assume b may already be below 1. The hackathon deadline (2026-12-06 17:00 UTC) falls on Phase 1 day 2.

---

## 7. Economics

All figures use $0.0446 per HBAR and a 15% fee. **[COMPUTED]** marks arithmetic done for this plan on cited inputs.

### 7.1 Hedera costs per action, and who pays

| Action | Cost | Payer |
|---|---|---|
| Move (CryptoUpdate) | ≈ $0.00022 | Holder |
| Allowance approval (once) | ≈ $0.05 | Holder |
| Fee pull (approved CryptoTransfer) | ≈ $0.0001 | Agent |
| Payout trigger (CryptoTransfer, 0 value or 1 tinybar) | ≈ $0.0001 | Agent |
| HCS message | $0.0008 budget (measured median ≈ $0.0003) | Agent |
| ScheduleCreate (optional path) | ≈ $0.01 | Agent |
| Topic create, agent account create (once) | $0.01, $0.05 | Agent |

Sources: [Hedera fees](https://docs.hedera.com/hedera/networks/mainnet/fees) and the measured medians in Section 2.1.

### 7.2 Variable cost per client per month [COMPUTED]

| Item | Amount |
|---|---|
| HCS: about 4 messages (decision or move, payout_trigger, fee_assessed, fee_collected) | $0.0012–0.0032 |
| Fee pull + payout trigger | $0.0002 |
| LLM: 1–2 explanations at about $0.003–0.015 each (architecture notes Q4, estimate), plus capped Q&A | $0.003–0.05 |
| Mirror reads: about 90 a month, inside the Hgraph Developer quota | $0 marginal |
| **Total** | **about $0.01–0.06** |

### 7.3 Fixed cost per month

| Item | Cost | Status |
|---|---|---|
| Hgraph Developer | $50 | Sourced ([Hgraph pricing](https://docs.hgraph.com/overview/pricing)) |
| HCS daily snapshot + P&L (2 messages a day) | about $0.05 | [COMPUTED] |
| LLM global cap | ≤ $60 (cap $2/day) | Design cap. Actual spend is likely much lower. |
| Hosting (containers, Postgres, S3, logs) | **Not researched.** The notes' $5–20/month covers only a mirror poller [ESTIMATE]. | Quote in Phase 1 |
| AWS KMS (2 asymmetric keys + sign calls) | **Not researched** | Quote in Phase 1 |
| Reown project, email provider, IP geolocation | **Not researched** | Phases 3–4 |
| Legal opinions, security review | **Not researched.** One-off. | Phase 4 |

**Known monthly fixed cost: about $50–110, plus the unresearched items.**

### 7.4 Revenue per client [COMPUTED]

| Holding and starting node | Extra reward per year | Fee per year (15%) | Fee per month |
|---|---|---|---|
| 100k HBAR on a removed node | 1,813 HBAR ($80.9) | 272 HBAR ($12.13) | $1.01 |
| 1M HBAR on a removed node | 18,130 HBAR ($809) | 2,719 HBAR ($121) | $10.11 |
| 100k HBAR on 0.0.23 (gap 2566) | 937 HBAR ($41.8) | 140 HBAR ($6.27) | $0.52 |
| 1M HBAR on 0.0.23 | 9,366 HBAR ($418) | 1,405 HBAR ($62.7) | $5.22 |
| 1M HBAR on 0.0.8 (gap 550) | 2,008 HBAR ($89.5) | 301 HBAR ($13.4) | $1.12 |
| 1M HBAR on 0.0.34 (gap 129) | 471 HBAR ($21.0) | 71 HBAR ($3.15) | $0.26 |

Inputs: R = 4967, 0.0.23 at 2401, 0.0.8 at 4417 and 0.0.34 at 4838 ([mirror /network/nodes](https://mainnet-public.mirrornode.hedera.com/api/v1/network/nodes?limit=25)). The first fee is reduced by the forfeited switch day. On 0.0.23 that is about 24 HBAR per 1M. On a removed node it is 0.

### 7.5 Revenue scenarios by segment, first 12 months [COMPUTED]

The pool sizes come from the crawl in Section 2.2. "Above floor" means accounts above the $5/yr fee floor.

| Segment | Extra reward per year (full segment) | Fee at 100% capture | 5% capture | 20% capture |
|---|---|---|---|---|
| Removed nodes, all ≥10k accounts (339.16M) | 6.15M HBAR | $41.1k | $2.1k | $8.2k |
| Removed nodes, above floor only (1,116 accounts, 303.3M) | 5.50M HBAR | $36.8k | $1.8k | $7.4k |
| 0.0.23 outside the large cluster (about 119M) | about 1.1M HBAR | $7.4k | $0.37k | $1.5k |
| 0.0.23 outside the cluster, above floor (199 accounts, 93.9M) | 0.88M HBAR | $5.9k | $0.29k | $1.2k |
| 0.0.8 (transient: the gap closes after about 56.5M moves) | 984k HBAR | ≤ $6.6k | — | — |
| 0.0.34 (transient: the gap closes after about 11.5M moves) | about 217k HBAR | ≤ $1.5k | — | — |
| **Total, all segments** | | **about $56.5k** | **about $2.8k** | **about $11.3k** |
| The 0.0.23 cluster, if it split and became a client | about 7.6M HBAR forgone a year (market notes Q1, estimate) | about $51k | low probability | — |

**Three facts shape the business.**
1. With a 12-month fee horizon, **revenue is mostly one-off per cohort**. Recurring revenue needs new broken states: future node removals, new over-cap nodes, and new holders.
2. Every fee scales with R. When the reserve falls, revenue falls too (Section 7.7).
3. The market notes' realistic view is "low thousands of dollars a year" (market notes Q2, estimate). The 5% column matches that.

### 7.6 Break-even [COMPUTED]

- Against the **known** fixed cost of about $50–110 a month, break-even needs about 53–116 paid removed-node clients of 100k HBAR, or about 5–11 clients of 1M HBAR.
- **5% capture of the above-floor removed-node segment** gives about $1.8k a year (about $153 a month). That is roughly break-even against the known costs, **before** hosting, KMS and legal.
- The market notes' "1–3 paying 0.0.23 users" break-even (market notes Q4, estimate) counted only a $5–20 hosting cost. It leaves out the paid mirror and LLM.

Conclusion: Restaker can cover its running costs at modest capture. It cannot fund a team from the retail segments alone. B2B (custodians, wallets) or grants decide whether it grows.

### 7.7 The 0.0.800 reserve and rates

When the unreserved balance falls below 85M, R is multiplied by b(2−b) with b = unreserved / 85M ([HIP-782](https://hips.hedera.com/hip/hip-782)). Every gain and every fee scales the same way. A removed-node gain equals R. A capped node's gap is R × (1 − 450M/S).

| Unreserved balance | b | Factor b(2−b) (code) | Factor b (linear stress) | Date at 261k/day net drain [COMPUTED, constant-drain scenario] |
|---|---|---|---|---|
| 85M | 1.000 | 1.000 | 1.000 | about 2027-01-23 (stress: 2027-01-03) |
| 75M | 0.882 | 0.986 | 0.882 | about 2027-03-02 |
| 70M | 0.824 | 0.969 | 0.824 | about 2027-03-21 |
| 60M | 0.706 | 0.913 | 0.706 | about 2027-04-29 |
| 42.5M | 0.500 | 0.750 | 0.500 | — |

Under the code's formula, rates fall **gently** at first: about 1.4% at 75M and about 8.7% at 60M. The constant-drain dates are a simple scenario. The real drain slows as R falls, and inflow (fees through 0.0.802) was not broken out ([staking notes Q5 gaps](https://mainnet-public.mirrornode.hedera.com/api/v1/accounts/0.0.800)). M1 and the daily reserve monitor replace the scenario with measured values.

**Restaker's own effect on the reserve.** Fixing every over-cap node raises payouts by up to about 27,500 HBAR a day. Moving all removed-node stake adds about 16,800 HBAR a day (339.16M × 4967 tinybar) [COMPUTED]. Both shorten the runway. This is the "systemic cost" a Council member could raise (market notes Q2, inference). The ledger reports it openly.

---

## 8. Risk register

Likelihood and impact ratings are judgments [ESTIMATE].

| ID | Category | Risk | L / I | Mitigation | Trigger to act |
|---|---|---|---|---|---|
| T1 | Technical | HashPack (or another wallet) will not sign a dApp-sent CryptoUpdate | M / H | V1. Guided manual path with mirror confirmation. Lead with passing wallets. | V1 fails |
| T2 | Technical | SDK version conflicts break the build or cause runtime `instanceof` errors | M / M | Separate packages, bytes-only boundaries, V12, CI pin check | V12 fails or a dependency upgrade |
| T3 | Technical | Wrong KMS signing recipe | L / H | V11 with a negative control. Ed25519 default. | V11 fails |
| T4 | Technical | Mirror outage, lag, or Hgraph lacks history | M / M | Failover, own archive, V13 | Health alerts |
| T5 | Technical | Third-party flows across midnight push a target over its cap (0.0.1412503 moved 374.7M) | M / M | β, volatility flag, ≤50% of capacity per period, spreading, monitoring | Buffer breach |
| T6 | Technical | A network property changes (0.0.121), so the formula drifts | L / H | V9, daily self-check, kill switch | Prediction mismatch |
| T7 | Technical | A node is removed without warning, and pending rewards on it are lost | M / M | Payout keeper keeps pending rewards small. Same-day alerts. V15. | Node absent |
| T8 | Technical | Rhizo or x402 is unavailable | M / L | Fallback chain. The LLM is non-critical. | V17 or health check |
| T9 | Technical | Rounding errors in fee assessments | L / H | Integer tinybar, golden tests, L3 reconciliation | Any mismatch |
| T10 | Technical | Wallet or Ledger firmware changes break flows | M / M | Nightly per-wallet end-to-end | Nightly failure |
| M1 | Market | **The single unidentified owner of the 0.0.23 cluster (about 812M) moves or splits.** The 0.0.23 gap disappears overnight. | M / M | Lead with the removed-node segment. Fees on realised gap only, so they fall to 0 cleanly. | 0.0.23 rate returns to R |
| M2 | Market | **The 0.0.800 reserve draws down.** All rates and fees fall. The runway is 29–50 days from 2026-12-05. | H / M | Revenue model scaled by b(2−b). Reserve monitor. Honest copy. | Unreserved < 85M |
| M3 | Market | **Hedera changes removed-node handling.** Issue #25701 ("NodeDelete clears pending staking rewards without distributing them") is open. A fix might pay pending rewards on removal, and could also change what happens to stake on removed nodes. **What the fix will do is unverified** ([issue #25701](https://github.com/hiero-ledger/hiero-consensus-node/issues/25701)). | M / H | Watch the issue. Ask Hedera (Section 9). The removed-node pitch rests on "earns 0% now", not on lost pending rewards. If stake is ever re-pointed automatically, this segment ends. Pivot to monitoring and B2B. | Issue activity, release notes |
| M4 | Market | A wallet adds a "full node" badge or per-node rates | M / M | Value lies in monitoring, alerts, the 365-day keeper and verified history. Partner with wallets through a free API. | V19 result, wallet releases |
| M5 | Market | The market is small and self-limiting (about $56.5k a year at 100% capture) | H / M | Low fixed costs, B2B, grants | Monthly metrics |
| M6 | Market | HBAR price falls, so dollar revenue falls | M / M | Costs are mostly fixed in USD. Keep the HBAR float small. | Price |
| M7 | Market | Restaker's moves raise payouts and may lower R for everyone (if removed-node stake is not in T). The Council views this badly. | L / M | V10. Open reporting on the ledger. Talk to the Council early. | Council feedback |
| C1 | Compliance | The paid personal recommendation counts as crypto-asset advice in the EU | M / H | EU excluded from the paid tier until counsel opines. Free general notice. | L1 |
| C2 | Compliance | The Nigerian proposed Rules (if adopted) cover the service as a non-custodial interface, staking service or robo-advisory | M / H | Nigerian residents excluded from paid and personalised services. Counsel. | L1, rule adoption |
| C3 | Compliance | The US grey area: the fee for a node-change recommendation sits outside the SEC staff statement's comfort zone | M / H | Paid tier off in the US until an opinion is received | L1 |
| C4 | Compliance | A name or trademark collision ("REStake") | M / M | Section 3.9 checks before any brand spend | Search results |
| C5 | Compliance | Disputes over the counterfactual fee basis | L / M | Fully published formula, archived snapshot hashes on HCS, refund-and-correction runbook | Support tickets |
| C6 | Compliance | Privacy: account IDs in a public ledger | L / M | Opt-in salted hash. Account IDs are public on Hedera anyway. | Counsel |
| O1 | Operational | Single operator, so the on-call burden falls on one person | H / M | Automation, kill switch, alerts, runbooks. Proposals can be paused without harm. | Incidents |
| O2 | Operational | The agent's HBAR balance runs out, so HCS, triggers and pulls stop | L / M | Alert below 14 days of spend. Top-ups logged as `capital`. | Alert |
| O3 | Operational | Operator key compromise | L / H | KMS, IAM least privilege, CloudTrail, rotation via the recovery key. The allowance cap limits the worst case. | Alert |
| O4 | Operational | Recovery key lost | L / H | Two physically separate copies. Rotation drill. | Quarterly drill |
| O5 | Operational | Hackathon pressure shortcuts Phase 1 | M / M | Hard freeze at 15:00 UTC on Dec 6. Gating tests first. | Dec 6 |
| O6 | Operational | Vendor dependence (Hgraph, AWS, Reown) | M / M | Fallbacks for the mirror. Exportable data. | Vendor incidents |

---

## 9. Open questions

### Hedera (developer relations and Discord)
1. Does stake on removed nodes count in `totalStakeRewardStart` (T)? V10 measures it. Please confirm the intended behaviour.
2. What will the fix for issue #25701 change? Will pending rewards be paid on NodeDelete? Will stake on removed nodes ever be re-pointed or cleared? What is the timeline?
3. How were node_ids 2, 3, 8, 13, 14, 16, 23, 24, 27, 28 and 29 removed? Is there an on-chain or official early signal for future removals?
4. What are the mainnet values in file 0.0.121 for `staking.*`, `scheduling.*`, `atomicBatch.*` and `hooks.*`?
5. Is the 0-value CryptoTransfer entry a supported, stable payout trigger? The code says it is kept "for mono-service fidelity".
6. Does the Council welcome tools that move stake off over-cap nodes, given that they raise payouts from 0.0.800? Is a top-up of 0.0.800 planned?
7. Hackathon:
   - Does an allowance-pulled success fee from a real holder count as "payment for work done"?
   - Does ledger activity after the build deadline count?
   - Does x402-paid inference count as "paying its own inputs"?
   - Can one project enter both Most Profitable and Smartest DeFi?
8. When will HIP-1195 hooks and HIP-1522 reach mainnet?
9. Can the Council or the Chainlink Labs node team pass a message to the operator of the 0.0.23 cluster?

### Wallets
- **HashPack:**
  - Will it sign a dApp-sent CryptoUpdate with `staked_node_id` over WalletConnect, and what does it show?
  - Will it support ScheduleCreate, ScheduleSign and Atomic Batch, and when?
  - Does the dApp-browser listing accept WalletConnect-only dApps, given the page says "HashConnect integration is required"?
  - Does the staking screen show per-node rate or fullness, and is a full-node badge planned?
  - Does a WalletConnect CryptoUpdate reach a Ledger device?
- **Kabila:** the same signing, schedule and staking-screen questions. Is there a dApp listing channel?
- **Dropp:** which Hedera native transaction types does it sign over WalletConnect?
- **Ledger (app-hedera):** is support planned for CryptoApproveAllowance, ScheduleSign, or the `batchKey` field?
- **Reown:** the plan and pricing for a production project.

### Data and inference vendors
- **Hgraph:** is the mirror `node_stake` table exposed in GraphQL? Is there an aggregate of rewarded stake per `staked_node_id`, intraday? What SLA comes with each plan?
- **Rhizo:** how does the upfront `exact` price map to tokens used? Are unused tokens refunded? What uptime is expected, and who operates it?

### Counsel
- **US.** Does preparing a holder-signed node change, with a fee on the extra reward, stay within the protocol-staking activities the SEC staff statement describes? Or is it advisory? Is an allowance-pulled success fee acceptable? Are any registrations needed?
- **EU.** Is a personalised node recommendation for a fee "advice on crypto-assets" under ESMA Q&A 2882? Is the free, equally accessible node-health page outside that? May EU users use the free move tool?
- **Nigeria.** Are the proposed Rules in force? Does Restaker fall under Rule 4(6)(d) (non-custodial transaction-initiation tool), 4(7) (staking) or 4(11) (robo-advisory)? What is the registration path, given that the onboarding portal is reported inactive? Does the operator's own residence or place of incorporation change the analysis?
- **All.**
  - Wording of terms and disclosures.
  - Consumer-law treatment of a counterfactual-based fee.
  - Data protection for account IDs written to a public ledger.
  - Trademark clearance for the chosen name.
  - Which legal entity should operate the service.

---

## 10. Appendix: sources

Every URL cited in this plan (122 unique links), grouped by type. All were cited in the research notes dated 2026-12-05. Mirror-node links return live data, so values change daily. The archived snapshot from Phase 1 is the fixed record.

### Hiero consensus node source and issues

- EndOfStakingPeriodUpdater.java: <https://github.com/hiero-ledger/hiero-consensus-node/blob/51e42c3db2095235f60d9fd1e4fa6f00fc18e41f/hedera-node/hedera-token-service-impl/src/main/java/com/hedera/node/app/service/token/impl/handlers/staking/EndOfStakingPeriodUpdater.java>
- StakingConfig.java: <https://github.com/hiero-ledger/hiero-consensus-node/blob/51e42c3db2095235f60d9fd1e4fa6f00fc18e41f/hedera-node/hedera-config/src/main/java/com/hedera/node/config/data/StakingConfig.java>
- StakingRewardsApi.java: <https://github.com/hiero-ledger/hiero-consensus-node/blob/51e42c3db2095235f60d9fd1e4fa6f00fc18e41f/hedera-node/hedera-token-service/src/main/java/com/hedera/node/app/service/token/api/StakingRewardsApi.java>
- EndOfStakingPeriodUtils.java: <https://github.com/hiero-ledger/hiero-consensus-node/blob/51e42c3db2095235f60d9fd1e4fa6f00fc18e41f/hedera-node/hedera-token-service-impl/src/main/java/com/hedera/node/app/service/token/impl/handlers/staking/EndOfStakingPeriodUtils.java>
- StakePeriodManager.java: <https://github.com/hiero-ledger/hiero-consensus-node/blob/51e42c3db2095235f60d9fd1e4fa6f00fc18e41f/hedera-node/hedera-token-service-impl/src/main/java/com/hedera/node/app/service/token/impl/handlers/staking/StakePeriodManager.java>
- StakingRewardsHandlerImpl.java: <https://github.com/hiero-ledger/hiero-consensus-node/blob/51e42c3db2095235f60d9fd1e4fa6f00fc18e41f/hedera-node/hedera-token-service-impl/src/main/java/com/hedera/node/app/service/token/impl/handlers/staking/StakingRewardsHandlerImpl.java>
- StakingRewardsHelper.java: <https://github.com/hiero-ledger/hiero-consensus-node/blob/51e42c3db2095235f60d9fd1e4fa6f00fc18e41f/hedera-node/hedera-token-service-impl/src/main/java/com/hedera/node/app/service/token/impl/handlers/staking/StakingRewardsHelper.java>
- RecordFinalizer.java: <https://github.com/hiero-ledger/hiero-consensus-node/blob/51e42c3db2095235f60d9fd1e4fa6f00fc18e41f/hedera-node/hedera-app/src/main/java/com/hedera/node/app/workflows/handle/dispatch/RecordFinalizer.java>
- issue #25701: <https://github.com/hiero-ledger/hiero-consensus-node/issues/25701>
- CryptoUpdateHandler.java: <https://github.com/hiero-ledger/hiero-consensus-node/blob/51e42c3db2095235f60d9fd1e4fa6f00fc18e41f/hedera-node/hedera-token-service-impl/src/main/java/com/hedera/node/app/service/token/impl/handlers/CryptoUpdateHandler.java>
- StakingValidator.java: <https://github.com/hiero-ledger/hiero-consensus-node/blob/51e42c3db2095235f60d9fd1e4fa6f00fc18e41f/hedera-node/hedera-token-service-impl/src/main/java/com/hedera/node/app/service/token/impl/validators/StakingValidator.java>
- SchedulingConfig.java: <https://github.com/hiero-ledger/hiero-consensus-node/blob/51e42c3db2095235f60d9fd1e4fa6f00fc18e41f/hedera-node/hedera-config/src/main/java/com/hedera/node/config/data/SchedulingConfig.java>
- HederaConfig.java: <https://github.com/hiero-ledger/hiero-consensus-node/blob/51e42c3db2095235f60d9fd1e4fa6f00fc18e41f/hedera-node/hedera-config/src/main/java/com/hedera/node/config/data/HederaConfig.java>
- AtomicBatchConfig.java: <https://github.com/hiero-ledger/hiero-consensus-node/blob/main/hedera-node/hedera-config/src/main/java/com/hedera/node/config/data/AtomicBatchConfig.java>
- AdjustHbarChangesStep.java: <https://github.com/hiero-ledger/hiero-consensus-node/blob/main/hedera-node/hedera-token-service-impl/src/main/java/com/hedera/node/app/service/token/impl/handlers/transfer/AdjustHbarChangesStep.java>
- HooksConfig.java: <https://github.com/hiero-ledger/hiero-consensus-node/blob/main/hedera-node/hedera-config/src/main/java/com/hedera/node/config/data/HooksConfig.java>
- StakePeriodManager.java (main branch): <https://github.com/hiero-ledger/hiero-consensus-node/blob/main/hedera-node/hedera-token-service-impl/src/main/java/com/hedera/node/app/service/token/impl/handlers/staking/StakePeriodManager.java>
- simpleFeesSchedules.json: <https://github.com/hiero-ledger/hiero-consensus-node/blob/51e42c3db2095235f60d9fd1e4fa6f00fc18e41f/hedera-node/configuration/mainnet/upgrade/simpleFeesSchedules.json>

### Hedera Improvement Proposals

- HIP-782: <https://hips.hedera.com/hip/hip-782>
- HIP-406: <https://hips.hedera.com/hip/hip-406>
- HIP-336: <https://github.com/hiero-ledger/hiero-improvement-proposals/blob/main/HIP/hip-336.md>
- HIP-1195: <https://github.com/hiero-ledger/hiero-improvement-proposals/blob/main/HIP/hip-1195.md>
- HIP-1522: <https://github.com/hiero-ledger/hiero-improvement-proposals/blob/main/HIP/hip-1522.md>
- HIP-406 (GitHub copy): <https://github.com/hiero-ledger/hiero-improvement-proposals/blob/main/HIP/hip-406.md>
- HIP-820: <https://github.com/hiero-ledger/hiero-improvement-proposals/blob/main/HIP/hip-820.md>
- HIP-423: <https://github.com/hiero-ledger/hiero-improvement-proposals/blob/main/HIP/hip-423.md>
- HIP-755: <https://github.com/hiero-ledger/hiero-improvement-proposals/blob/main/HIP/hip-755.md>
- HIP-551: <https://github.com/hiero-ledger/hiero-improvement-proposals/blob/main/HIP/hip-551.md>

### Hedera mirror node (live data, 2026-12-05)

- mirror /network/exchangerate: <https://mainnet-public.mirrornode.hedera.com/api/v1/network/exchangerate>
- mirror /accounts by balance (the endpoint used for the account crawls): <https://mainnet-public.mirrornode.hedera.com/api/v1/accounts?account.balance=gte:100000000000000&limit=100&balance=true>
- mirror /network/nodes: <https://mainnet-public.mirrornode.hedera.com/api/v1/network/nodes?limit=25>
- mirror /network/nodes, page 2: <https://mainnet-public.mirrornode.hedera.com/api/v1/network/nodes?limit=25&node.id=gt:35>
- mirror /network/stake: <https://mainnet-public.mirrornode.hedera.com/api/v1/network/stake>
- mirror OpenAPI: <https://mainnet-public.mirrornode.hedera.com/api/v1/docs/openapi.yml>
- rewards 0.0.10928850: <https://mainnet-public.mirrornode.hedera.com/api/v1/accounts/0.0.10928850/rewards?limit=100>
- mirror NODESTAKEUPDATE: <https://mainnet-public.mirrornode.hedera.com/api/v1/transactions?transactiontype=NODESTAKEUPDATE&limit=25&order=desc>
- mirror CRYPTOUPDATEACCOUNT: <https://mainnet-public.mirrornode.hedera.com/api/v1/transactions?transactiontype=CRYPTOUPDATEACCOUNT&limit=15&order=desc&result=success>
- transactions 0.0.10928850: <https://mainnet-public.mirrornode.hedera.com/api/v1/transactions?account.id=0.0.10928850&limit=25&order=desc>
- transactions 0.0.10223690: <https://mainnet-public.mirrornode.hedera.com/api/v1/transactions?account.id=0.0.10223690&limit=5&order=desc>
- account 0.0.10928850: <https://mainnet-public.mirrornode.hedera.com/api/v1/accounts/0.0.10928850>
- schedule 0.0.10964594: <https://mainnet.mirrornode.hedera.com/api/v1/schedules/0.0.10964594>
- mirror CRYPTOUPDATEACCOUNT: <https://mainnet-public.mirrornode.hedera.com/api/v1/transactions?transactiontype=CRYPTOUPDATEACCOUNT&limit=100&order=desc&result=success>
- mirror CRYPTOAPPROVEALLOWANCE: <https://mainnet-public.mirrornode.hedera.com/api/v1/transactions?transactiontype=CRYPTOAPPROVEALLOWANCE&limit=50&order=desc&result=success>
- example tx: <https://mainnet-public.mirrornode.hedera.com/api/v1/transactions/0.0.10231006-1796468737-462943879>
- transactions 0.0.1412503: <https://mainnet-public.mirrornode.hedera.com/api/v1/transactions?account.id=0.0.1412503&limit=8&order=desc>
- testnet /network/nodes: <https://testnet.mirrornode.hedera.com/api/v1/network/nodes>
- testnet /network/stake: <https://testnet.mirrornode.hedera.com/api/v1/network/stake>
- transactions 0.0.9203808: <https://mainnet-public.mirrornode.hedera.com/api/v1/transactions?account.id=0.0.9203808&limit=25&order=desc>
- mirror 0.0.800 historical balances: <https://mainnet-public.mirrornode.hedera.com/api/v1/balances?account.id=0.0.800&timestamp=lte:1764892800>
- mirror /network/nodes (limit 50): <https://mainnet-public.mirrornode.hedera.com/api/v1/network/nodes?limit=50>
- rewards 0.0.3452: <https://mainnet-public.mirrornode.hedera.com/api/v1/accounts/0.0.3452/rewards?limit=12>
- transactions 0.0.8490652: <https://mainnet-public.mirrornode.hedera.com/api/v1/transactions?account.id=0.0.8490652&limit=100&order=asc&timestamp=gte:1741960000>
- mirror NODESTAKEUPDATE: <https://mainnet-public.mirrornode.hedera.com/api/v1/transactions?transactiontype=NODESTAKEUPDATE&limit=5&order=desc>
- mirror /accounts pitfall: <https://mainnet-public.mirrornode.hedera.com/api/v1/accounts?account.balance=gt:100000000000000&limit=5>
- mirror account 0.0.800: <https://mainnet-public.mirrornode.hedera.com/api/v1/accounts/0.0.800>
- mirror NODECREATE: <https://mainnet-public.mirrornode.hedera.com/api/v1/transactions?transactiontype=NODECREATE&order=desc>
- mirror rewards 0.0.10223690: <https://mainnet-public.mirrornode.hedera.com/api/v1/accounts/0.0.10223690/rewards>
- mirror account 0.0.10571514 (Blocky402 fee payer): <https://mainnet.mirrornode.hedera.com/api/v1/accounts/0.0.10571514>

### Hedera and Hiero documentation, blogs and repositories

- Hedera docs: staking: <https://docs.hedera.com/hedera/core-concepts/staking/staking>
- Hedera fees: <https://docs.hedera.com/hedera/networks/mainnet/fees>
- Hedera docs: mirror node: <https://docs.hedera.com/hedera/core-concepts/mirror-nodes/hedera-mirror-node>
- hedera.com/agent-accounts: <https://hedera.com/agent-accounts.md>
- hedera.com BitGo case study: <https://hedera.com/case-study/bitgo/>
- mirror node_stake migration: <https://github.com/hiero-ledger/hiero-mirror-node/blob/main/importer/src/main/resources/db/migration/v1/V1.60.2__node_stake.sql>
- hiero-sdk-js: <https://github.com/hiero-ledger/hiero-sdk-js>
- Hedera docs: AWS KMS: <https://docs.hedera.com/native/tutorials/advanced/hsm-signing/aws-kms>
- hedera-dev/erc-8004-contracts: <https://github.com/hedera-dev/erc-8004-contracts>
- npm @hiero-ledger/sdk: <https://www.npmjs.com/package/@hiero-ledger/sdk>
- Hedera docs: submit a message: <https://docs.hedera.com/hedera/sdks-and-apis/sdks/consensus-service/submit-a-message>
- Hedera docs, Pyth page ("import from @hiero-ledger/sdk"): <https://docs.hedera.com/evm/integrations/oracles/pyth.md>
- hiero-local-node repository: <https://github.com/hiero-ledger/hiero-local-node>
- tutorial-ucp-hedera: <https://github.com/hedera-dev/tutorial-ucp-hedera>
- Hedera release notes: <https://docs.hedera.com/learn/release-notes/services.md>
- Hedera blog: <https://hedera.com/blog/chainlink-labs-furthers-enterprise-focus-joins-hedera-governing-council>
- validate-submission rubric: <https://github.com/hedera-dev/hedera-skills/blob/main/plugins/hackathon-helper/skills/validate-submission/SKILL.md>

### Wallets and wallet connection

- HashPack FAQ: <https://www.hashpack.app/post/hedera-staking-rewards-faq-hashpack-web3-wallet>
- sign_transaction.c: <https://github.com/LedgerHQ/app-hedera/blob/main/src/sign_transaction.c>
- staking.c: <https://github.com/LedgerHQ/app-hedera/blob/main/src/staking.c>
- transaction_body.proto: <https://github.com/LedgerHQ/app-hedera/blob/main/proto/transaction_body.proto>
- HashPack docs: dApp browser: <https://docs.hashpack.app/dapp-developers/dapp-browser>
- HashPack dApp-browser listing form: <https://docs.google.com/forms/d/e/1FAIpQLSdw5MYbw0F10oyUgZBW_lmgupSchCESH6FNVu2TPpz-_dZD5g/viewform>
- hedera-wallet-connect README: <https://github.com/hashgraph/hedera-wallet-connect/blob/main/README.md>
- DAppSigner.ts: <https://github.com/hashgraph/hedera-wallet-connect/blob/main/src/lib/dapp/DAppSigner.ts>
- hedera-wallet-connect package.json: <https://github.com/hashgraph/hedera-wallet-connect/blob/main/package.json>
- HashPack docs: <https://docs.hashpack.app/dapp-developers/walletconnect>
- HashPack blog: <https://hashpack.app/post/how-to-enable-hedera-native-staking-on-your-ledger-device-with-hashpack>
- methods.ts: <https://github.com/hashgraph/hedera-wallet-connect/blob/main/src/lib/shared/methods.ts>

### Agent tooling, inference, identity and packages

- #1190: <https://github.com/hashgraph/hedera-agent-kit-js/issues/1190>
- Rhizo /v1/models: <https://api.rhizo.reza.dev/v1/models>
- Blocky402 discovery: <https://api.blocky402.com/discovery/resources?limit=100>
- Anthropic pricing: <https://platform.claude.com/docs/en/about-claude/pricing>
- x402 hedera package.json: <https://github.com/x402-foundation/x402/blob/main/typescript/packages/mechanisms/hedera/package.json>
- npm @hashgraph/hedera-agent-kit: <https://www.npmjs.com/package/@hashgraph/hedera-agent-kit>
- account.zod.ts: <https://github.com/hashgraph/hedera-agent-kit-js/blob/main/packages/core/src/shared/parameter-schemas/account.zod.ts>
- Registry Broker OpenAPI: <https://hol.org/registry/api/v1/openapi.json>
- #177: <https://github.com/hashgraph-online/standards-sdk/issues/177>

### Infrastructure and data providers

- CoinGecko: <https://api.coingecko.com/api/v3/simple/price?ids=hedera-hashgraph&vs_currencies=usd>
- Hgraph pricing: <https://docs.hgraph.com/overview/pricing>
- Validation Cloud: <https://www.validationcloud.io/hedera>
- AWS What's New: <https://aws.amazon.com/about-aws/whats-new/2025/11/aws-kms-edwards-curve-digital-signature-algorithm>
- KMS Sign API: <https://docs.aws.amazon.com/kms/latest/APIReference/API_Sign.html>
- pg-boss scheduling docs: <https://github.com/timgit/pg-boss/blob/HEAD/docs/api/scheduling.md>

### Market, competition and hackathon

- merc: <https://github.com/DikshitRJ/merc>
- CompIt: <https://github.com/HappyCatProductions/compit>
- The Block: <https://www.theblock.co/post/310817/hedera-crypto-custodian-copper-institutional-access-hbar-tokens>
- Stader: <https://staderlabs.com/blog/hbarx-rewards-explained>
- Kraken: <https://support.kraken.com/hc/en-us/articles/360037682011>
- Genfinity: <https://genfinity.io/2026/11/04/hedera-october-2026-intelligence-report/>
- Lido: <https://lido.fi/how-lido-works/protocol-fee>
- Lido core: <https://github.com/lidofinance/core/blob/HEAD/contracts/common/lib/MinFirstAllocationStrategy.sol>
- Jito steward parameters: <https://go.jito.network/docs/stakenet/jito-steward/parameters/>
- eco-stake/restake-ui: <https://www.github.com/eco-stake/restake-ui>
- Everstake guide: <https://everstake.one/blog/how-to-auto-compound-staking-rewards-in-cosmos-chains-with-restake-app>
- PaidBy README: <https://github.com/DmitriyTopka/paidby>
- FoolProof PROOF.md: <https://github.com/Lakshmikanth-3/FoolProof/blob/main/proofs/phase-8/PROOF.md>
- HBAR Foundation: <https://hbarfoundation.org>

### Compliance

- SEC Peirce statement: <https://www.sec.gov/newsroom/speeches-statements/peirce-statement-protocol-staking-052925>
- Crenshaw dissent: <https://www.sec.gov/newsroom/speeches-statements/crenshaw-statement-protocol-staking-052925>
- ESMA Q&A 2067: <https://www.esma.europa.eu/publications-data/questions-answers/2067>
- ESMA Q&A 2882: <https://www.esma.europa.eu/publications-data/questions-answers/2882>
- SEC Nigeria proposed rules PDF: <https://sec.gov.ng/documents/1503/Proposed_Rules_on_Digital_and_Virtual_Asset_Operations_Custody_and_Markets.pdf>
- consultation page: <https://sec.gov.ng/for-investors/proposed-rules-digital-and-virtual-assets-operations-custody-and-markets/>

### Research notes this plan is built on (local files)

- `/Users/damiafo/Documents/projects/research_notes/Restaker build plan/staking_protocol_mechanics.md`
- `/Users/damiafo/Documents/projects/research_notes/Restaker build plan/wallet_signing_and_fees.md`
- `/Users/damiafo/Documents/projects/research_notes/Restaker build plan/market_customers_compliance.md`
- `/Users/damiafo/Documents/projects/research_notes/Restaker build plan/architecture_and_ops.md`
- Raw data used to re-check the removed-node totals and the HIP-782 formula: `/Users/damiafo/Documents/projects/research_notes/Restaker build plan/raw_data/restaker_data/` (`acc_10k.json`, `nodes1.json`, `nodes2.json`, `stake.json`, `hip-782.md`)
- Background: `/Users/damiafo/Documents/projects/reports/Partner track product ideas.md` (the Restake card in the Hedera section)
