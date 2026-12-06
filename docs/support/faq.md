# Restaker FAQ

Short answers to the questions people ask most (build plan Phase 3 task G1). Every number names the section of the
build plan (`buildplan.md`) it comes from. Numbers marked "computed" are worked out here from the plan's numbers.

## Why does the day I switch nodes earn nothing?

Hedera pays staking rewards per day (a "staking period"). One period is one UTC day (plan §2.1).

When you change the node you stake to, the network does two things (plan §2.1, "Cost of a switch"):

1. It pays your pending rewards up to the day before.
2. It restarts your staking from today.

So the day of the switch earns nothing on either node. The time of day does not matter: switching at 00:01 UTC or
at 23:59 UTC costs the same one day.

The cost of a switch is one day at your old node's rate, plus a network fee of about $0.00022 (plan §2.1).

- If your old node was removed, it pays 0. You lose nothing by switching (plan §7.4).
- If your old node is full, you lose one day at its lower rate. For 1M HBAR on 0.0.23 that is about 24 HBAR
  (plan §7.4).

Restaker counts this lost day before it suggests a move. It suggests a move only if 30 days of extra reward are at
least 5 times the lost day (plan §3.3). It also subtracts the lost day from your first fee (plan §3.2).

Restaker sends suggestions right after the 00:00 UTC snapshot, so you have the whole day to sign. Sign before
23:45 UTC. A move that lands after midnight loses the next day instead (plan §3.3).

Some readers of HIP-406 think the old node still pays for the switch day. The network's code says it does not.
Restaker uses the code's reading, which is the cautious one, and tests it on testnet (plan §2.5, test V8).

## Why can my reward rate fall?

There are three reasons. Restaker cannot change any of them.

**1. The reward reserve (account 0.0.800) runs low.** Rewards come from account 0.0.800. HIP-782 says that when
its unreserved balance is below 85M HBAR, every rate is scaled down (plan §2.1, §7.7). The scale is b(2−b), where
b = unreserved balance ÷ 85M (plan §2.1).

| Unreserved balance | Rates fall by about |
| ------------------ | ------------------- |
| 85M or more        | 0%                  |
| 75M                | 1.4%                |
| 60M                | 8.7%                |

Source: plan §7.7.

On 2026-12-05 the unreserved balance was 97.91M HBAR, above 85M, so rates were not scaled (plan §2.1). At the
recent drain the balance reaches 85M around 2027-01-23. In a worse case it is around 2027-01-03 (plan §2.5). We
re-read the reserve every day and do not assume a fixed date (plan §2.5).

This affects every staker on every node. Moving nodes does not avoid it.

**2. More HBAR is staked network-wide.** The most the network pays is 6849 tinybar per HBAR per day, 2.5% a year
(plan §2.1). That full rate holds only while at most 6.5B HBAR is rewarded. Above 6.5B, the rate is scaled by
6.5B ÷ the rewarded stake, so new stake lowers it for everyone (plan §2.1). On 2026-12-05 about 8.96B HBAR was
rewarded, so the rate R was 6849 × 6.5B ÷ 8.96B = 4967 tinybar per HBAR per day, about 1.81% a year (plan §2.1).

**3. Your node becomes full.** A node pays the full rate on up to 450M HBAR. Above that, everyone on the node
shares the capped amount. The node's rate is R × 450M ÷ its rewarded stake (plan §2.1, "Cap behaviour"). Example:
0.0.23 held 930.66M, so it paid 4967 × 450 ÷ 930.66 = 2401 instead of 4967 (plan §2.1).

Restaker watches for the third case and suggests a move. It cannot help with the first two.

## How is the fee computed?

You pay only on the **extra** reward you actually received because you moved. You never pay on the reward you
would have earned anyway (plan §3.2).

- **Rate:** 15% of the extra reward (plan §3.2).
- **How long:** 12 months after your move (plan §3.2).
- **How often:** once a month (plan §3.2).

**The formula** (plan §3.2). For each day you were rewarded:

> extra = your stake that day (whole HBAR) × (new node's rate − old node's rate)

- The rates are the ones the network published for that day. Restaker keeps its own copy of each day's data.
- If your old node was removed, its rate counts as 0.
- Your first month subtracts the day you lost by switching.
- The monthly fee is 15% of the sum.

If the gap closes (for example your old node stops being full), the extra reward is 0 and the fee is 0. Nothing
needs to change on your side (plan §3.2).

**Example 1: 100,000 HBAR on a removed node** (plan §7.4, with R = 4967).

- Your old node pays 0. Your new node pays 4967 tinybar per HBAR per day.
- Extra per day: 100,000 × 4967 tinybar = 4.967 HBAR (computed).
- Extra per year: about 1,813 HBAR. Fee per year: about 272 HBAR (plan §7.4).
- A 30-day month: 149.01 HBAR extra, so a fee of 22.35 HBAR (computed).
- The switch day costs nothing here, because the old node paid 0 (plan §7.4).

**Example 2: 1,000,000 HBAR on 0.0.23** (plan §7.4, old rate 2401, new rate 4967).

- Gap: 4967 − 2401 = 2566 tinybar per HBAR per day (plan §7.4).
- Extra per day: 1,000,000 × 2566 tinybar = 25.66 HBAR (computed).
- Extra per year: about 9,366 HBAR. Fee per year: about 1,405 HBAR (plan §7.4).
- First 30-day month: 769.8 HBAR extra, minus the lost switch day of about 24 HBAR, is about 745.8 HBAR. The fee is
  about 111.9 HBAR (computed).

Real rates change every day, so real fees differ from these examples.

**How we collect it.** You approve an HBAR allowance once, for about $0.05 (plan §3.2, §7.1). It is capped at the
projected 12-month fee, which you see before you sign (plan §3.2). We never pull more than the month's assessed fee
(plan §3.2). Every assessment and every pull is published on our public ledger topic (plan §3.2, §4.3).

Ledger hardware wallets cannot sign an allowance. Ledger users get a monthly invoice they sign instead (plan §3.2).

We offer the paid service only when the projected fee is at least $5 a year. Below that, you get the free check,
the move button and alerts, with no fee and no allowance (plan §3.2).

## How do I revoke the allowance?

Approve an allowance of **0 HBAR** to Restaker's account. On Hedera a new approval replaces the old amount, so 0
removes it (plan §2.1, "Allowances").

1. Open your wallet's allowance screen.
2. Choose the HBAR allowance for Restaker's agent account.
3. Set the amount to 0 and sign. The network fee is about $0.05 (plan §2.1, "Fees").

After that, Restaker cannot pull any fee from your account. Our ledger records the change as an `allowance`
message with state `revoked` (plan §4.3).

You can check what any account may spend from yours on the mirror node:

```
https://mainnet-public.mirrornode.hedera.com/api/v1/accounts/<your 0.0.x>/allowances/crypto
```

Revoking does not move your stake. Your account stays on the node you chose. Restaker never holds your keys, and
only you can change your node (plan §2.1, §3.1).

Allowances on Hedera never expire on their own (plan §2.1). If you stop using Restaker, revoke the allowance.
