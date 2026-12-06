# Cost quotes (task A5)

Public list prices for every cost the build plan marks "not researched" or needs priced (Sections 4.6 and 7.3).
All prices were fetched on **2026-12-06**. Region is AWS US East (N. Virginia) unless stated. Prices exclude tax.
Nothing was signed up for or bought.

How to read this file:

- A price with a link is a public list price from that page.
- **[UNVERIFIED]** marks a price or fact I could not confirm on an official page.
- **[ESTIMATE]** marks a volume or count that is a judgment, not a measured fact.
- Monthly figures use 730 hours a month. HBAR figures use the plan's rate of $0.0446 per HBAR.
- EUR prices are converted at the ECB reference rate of 2026-12-04, **1 EUR = 1.0801 USD**
  ([ECB](https://www.ecb.europa.eu/stats/eurofxref/eurofxref-daily.xml)).

For AWS, the marketing pricing pages render their tables in the browser. The figures below come from the **AWS Price
List** JSON files, which are AWS's own machine-readable price lists. The publication date of each file is given.

## 1. Volumes used for the estimates

These come from the build plan. Each line cites the section.

| Volume                           | Phase 1 (Dec 2026)                                                 | Phase 2 (shadow mode)                                       | Phase 3 (closed beta)                       | Phase 4 (launch)                                                                 |
| -------------------------------- | ------------------------------------------------------------------ | ----------------------------------------------------------- | ------------------------------------------- | -------------------------------------------------------------------------------- |
| Clients                          | 0                                                                  | 0 (shadow mode)                                             | ≥10 beta holders (Phase 3 exit)             | 56 to 223 paid [ESTIMATE: 5% and 20% of 1,116 above-floor accounts, Section 7.5] |
| HCS messages, fixed              | about 3 a day: `snapshot`, `pnl_daily`, `cost` (Sections 4.3, 7.3) | same                                                        | same                                        | same                                                                             |
| HCS messages, decisions          | 0                                                                  | up to about 50 a day, then one `decision_set` (Section 4.3) | same                                        | same                                                                             |
| Archive objects                  | 1 snapshot a day (Section 3.4)                                     | + weekly crawl, about 1,057 pages (Section 3.4)             | same                                        | same                                                                             |
| Mirror reads                     | snapshot, health every 10 min, weekly crawl (Section 4.5)          | same                                                        | + about 90 per client a month (Section 7.2) | same                                                                             |
| Variable cost per client a month | n/a                                                                | n/a                                                         | $0.01 to $0.06 (Section 7.2)                | $0.01 to $0.06 (Section 7.2)                                                     |

**Archive size, measured from this repo.** The fixtures in `packages/core/test/fixtures/mainnet/pd-20792/` hold one
day's raw files: `network-nodes-1.json` 179,832 B, `network-nodes-2.json` 44,134 B, `network-stake.json` 573 B. That is
about **225 KB a day**, about 6.7 MB a month and about 82 MB a year. Two crawl pages there are 20,184 B and 25,867 B, so
one full crawl of about 1,057 pages is about 21 to 27 MB. If every weekly crawl is also kept raw, add about 90 to 117 MB
a month. **Year-one archive: at most about 1.5 GB.**

## 2. AWS KMS

Source: AWS Price List, AWS KMS, us-east-1, published 2026-11-25
([JSON](https://pricing.us-east-1.amazonaws.com/offers/v1.0/aws/awskms/current/us-east-1/index.json);
[pricing page](https://aws.amazon.com/kms/pricing/)).

| Item                                                      | Price                   | Unit                               |
| --------------------------------------------------------- | ----------------------- | ---------------------------------- |
| Customer managed key (any key spec, including asymmetric) | $1.00                   | per key per month, prorated hourly |
| Asymmetric requests, excluding RSA 2048                   | $0.15                   | per 10,000 requests                |
| RSA 2048 requests (not used)                              | $0.03                   | per 10,000 requests                |
| Symmetric requests (not used)                             | $0.03                   | per 10,000 requests                |
| Free tier                                                 | 20,000 requests a month | does **not** cover asymmetric keys |

- `ECC_NIST_EDWARDS25519` and `ECC_SECG_P256K1` are both asymmetric keys. The price list has one rate for all
  asymmetric requests except RSA 2048, so both specs cost the same: **$1 a key a month and $0.15 per 10,000 Sign or
  GetPublicKey calls.**
- The pricing page says requests "that reference asymmetric KMS keys are excluded from the free tier."
- Whether a key that is **scheduled for deletion** is still billed during its waiting period: **[UNVERIFIED]**. This
  matters only for the two V11 test keys.

**Request count [ESTIMATE].** Each HCS message needs two KMS signatures: the operator key (payer) and the ledger key
(submit key). Each fee pull, payout trigger or x402 payment needs one. If the `health` job calls GetPublicKey every
10 minutes, that is 4,320 calls a month.

| Phase | Keys                                          | Requests a month | Monthly cost                             |
| ----- | --------------------------------------------- | ---------------- | ---------------------------------------- |
| 1     | 2 production (+2 V11 test keys until deleted) | about 4,500      | $2.07 (up to $4.07 while test keys bill) |
| 2–3   | 2                                             | about 7,600      | $2.11                                    |
| 4     | 2                                             | about 8,500      | $2.13                                    |

## 3. AWS CloudTrail

Source: [CloudTrail pricing page](https://aws.amazon.com/cloudtrail/pricing/); AWS Price List, AWS CloudTrail,
us-east-1, published 2026-11-25
([JSON](https://pricing.us-east-1.amazonaws.com/offers/v1.0/aws/AWSCloudTrail/current/us-east-1/index.json)).

| Item                                                       | Price | Unit               |
| ---------------------------------------------------------- | ----- | ------------------ |
| First copy of management events delivered to S3 by a trail | free  | n/a                |
| Event history (last 90 days)                               | free  | n/a                |
| Additional copies of management events                     | $2.00 | per 100,000 events |
| Data events                                                | $0.10 | per 100,000 events |
| CloudTrail Lake ingestion (1-year retention)               | $0.75 | per GB             |

- KMS `Sign` and `GetPublicKey` calls are logged as **management** events, so one trail covers them for free:
  **[UNVERIFIED]** on an AWS page in this pass.
- The only cost is S3 storage for the log files. At about 10,000 events a month that is a few MB: under $0.01.
- **Monthly estimate, all phases: $0.00 to $0.01.** CloudTrail Lake is not needed.

## 4. Host for the agent and the API

The plan runs `apps/agent`, `apps/api` and `apps/web` (Section 3.7). One small always-on host can run all three in
the early phases [ESTIMATE]. The plan's note: "The choice of AWS is a design decision, because the keys live in KMS"
(Section 4.6). A host outside AWS can still call KMS, but it needs a long-lived IAM access key instead of an instance
role.

### 4.1 AWS EC2 t4g.small

Source: AWS EC2 on-demand price map, Linux, us-east-1, published 2026-12-03
([JSON](<https://b0.p.awsstatic.com/pricing/2.0/meteredUnitMaps/ec2/USD/current/ec2-ondemand-without-sec-sel/US%20East%20(N.%20Virginia)/Linux/index.json>);
[pricing page](https://aws.amazon.com/ec2/pricing/on-demand/)). Public IPv4: AWS Price List, Amazon VPC, published
2026-12-04 ([JSON](https://pricing.us-east-1.amazonaws.com/offers/v1.0/aws/AmazonVPC/current/us-east-1/index.json)).

| Item                                      | Price   | Unit         | Monthly    |
| ----------------------------------------- | ------- | ------------ | ---------- |
| t4g.small (2 vCPU, 2 GiB, Arm)            | $0.0168 | per hour     | $12.26     |
| t4g.micro (2 vCPU, 1 GiB), for comparison | $0.0084 | per hour     | $6.13      |
| Public IPv4 address, in use               | $0.005  | per hour     | $3.65      |
| EBS gp3 root volume, 20 GB                | $0.08   | per GB-month | $1.60      |
| **Total**                                 |         |              | **$17.51** |

The EBS rate is from the example on the [EBS pricing page](https://aws.amazon.com/ebs/pricing/), which does not name
the region. The us-east-1 gp3 rate is **[UNVERIFIED]**.

### 4.2 AWS Lightsail

Source: [Lightsail pricing](https://aws.amazon.com/lightsail/pricing/).

| Bundle (Linux, with IPv4)                  | Monthly |
| ------------------------------------------ | ------- |
| 1 GB RAM, 2 vCPU, 40 GB SSD, 2 TB transfer | $7      |
| 2 GB RAM, 2 vCPU, 60 GB SSD, 3 TB transfer | $12     |
| 4 GB RAM, 2 vCPU, 80 GB SSD, 4 TB transfer | $24     |

The IPv4 address is included. IPv6-only bundles are $1.50 to $4 cheaper.

### 4.3 Fly.io

Source: [Fly.io pricing](https://docs.fly.io/about/pricing) (Ashburn `iad`).

| Item                             | Price  | Unit         |
| -------------------------------- | ------ | ------------ |
| shared-cpu-1x, 512 MB, always on | $3.69  | per month    |
| shared-cpu-1x, 1 GB, always on   | $6.70  | per month    |
| shared-cpu-2x, 2 GB, always on   | $13.39 | per month    |
| Volume storage                   | $0.15  | per GB-month |
| Dedicated IPv4 (optional)        | $2.00  | per month    |

Two 1 GB machines (agent, API and web): **$13.40 a month**.

### 4.4 Hetzner Cloud

Source: [Hetzner Regular Performance](https://www.hetzner.com/cloud/regular-performance) and
[Cost-Optimized](https://www.hetzner.com/cloud/cost-optimized). Prices exclude VAT and include one IPv4.

| Plan                  | Location                | Spec                       | EUR a month | USD a month |
| --------------------- | ----------------------- | -------------------------- | ----------- | ----------- |
| CX23 (Cost-Optimized) | EU                      | 2 vCPU, 4 GB, 40 GB, 20 TB | €5.99       | $6.47       |
| CPX12                 | Falkenstein/Nuremberg   | 1 vCPU, 2 GB, 40 GB, 20 TB | €11.99      | $12.95      |
| CPX12                 | Helsinki                | 1 vCPU, 2 GB, 40 GB, 20 TB | €9.99       | $10.79      |
| CPX11                 | US (Ashburn, Hillsboro) | 2 vCPU, 2 GB, 40 GB, 1 TB  | €17.99      | $19.43      |

- On 2026-12-06 every Create button on both pages read "This product is currently unavailable. Please check back
  later."
- Hetzner raised cloud prices on 2026-04-01 and again on 2026-06-15 (for new orders), per third-party reports
  ([Tom's Hardware](https://www.tomshardware.com/tech-industry/hetzner-to-raise-prices-by-up-to-37-percent-from-april-1);
  [Northflank](https://northflank.com/blog/hetzner-cloud-server-price-increases)). Hetzner's own price-adjustment page
  returned 404 when fetched: **[UNVERIFIED]** on an official page.
- Hetzner has no managed Postgres on these pages. Postgres would run on the same server: **[UNVERIFIED]** whether a
  managed option exists elsewhere in Hetzner's range.

## 5. Managed Postgres

Postgres holds every table in Section 4.4 and the pg-boss queue. Year-one data is small (a few GB at most)
[ESTIMATE]. pg-boss polls the database all the time, so a database that scales to zero never sleeps.

| Option                                          | Spec                                 | Price                                   | Monthly          | Source                                                                                                                                                    |
| ----------------------------------------------- | ------------------------------------ | --------------------------------------- | ---------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| AWS RDS PostgreSQL db.t4g.micro, Single-AZ      | 2 vCPU, 1 GiB                        | $0.016 per hour                         | $11.68           | AWS Price List, Amazon RDS, published 2026-12-02 ([JSON](https://pricing.us-east-1.amazonaws.com/offers/v1.0/aws/AmazonRDS/current/us-east-1/index.json)) |
| + RDS gp3 storage, 20 GB                        |                                      | $0.115 per GB-month                     | $2.30            | same                                                                                                                                                      |
| + RDS backup storage beyond the free allocation |                                      | $0.095 per GB-month                     | about $0         | same                                                                                                                                                      |
| **RDS total**                                   |                                      |                                         | **$13.98**       |                                                                                                                                                           |
| AWS RDS db.t4g.small (for comparison)           | 2 vCPU, 2 GiB                        | $0.032 per hour                         | $23.36 + storage | same                                                                                                                                                      |
| AWS Lightsail database, 1 GB                    | 1 core, 40 GB SSD, **no encryption** | flat                                    | $15              | [Lightsail pricing](https://aws.amazon.com/lightsail/pricing/)                                                                                            |
| AWS Lightsail database, 2 GB                    | 1 core, 80 GB SSD, encrypted         | flat                                    | $30              | same                                                                                                                                                      |
| Fly Managed Postgres, Developer                 | shared-1x, 256 MB, storage included  | flat                                    | $4               | [Fly MPG docs](https://docs.fly.io/mpg)                                                                                                                   |
| Fly Managed Postgres, Basic                     | shared-2x, 1 GB, HA and backups      | $38 + $0.28 per GB-month                | $38.28 (1 GB)    | same                                                                                                                                                      |
| Neon, Launch plan                               | 0.25 CU always on [ESTIMATE]         | $0.106 per CU-hour + $0.35 per GB-month | $19.70 (1 GB)    | [Neon pricing](https://neon.com/pricing)                                                                                                                  |

- The 20 GB RDS minimum storage size is **[UNVERIFIED]** in this pass.
- The Lightsail 1 GB database is listed with "Encryption: No". The 2 GB plan and up are encrypted.
- Neon's smallest compute size (0.25 CU) is **[UNVERIFIED]**. Neon suspends idle compute after 5 minutes, but pg-boss
  keeps it awake.
- Fly says "All plans include high availability and backups."

## 6. Object storage for the archive

Size from Section 1: at most about 1.5 GB in year one, about 5,000 PUTs a month once the weekly crawl is archived.

| Option                                 | Price                      | Monthly estimate                           | Source                                                                                                                                                  |
| -------------------------------------- | -------------------------- | ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| AWS S3 Standard, first 50 TB           | $0.023 per GB-month        | $0.00 (Phase 1) to $0.04 (end of year one) | AWS Price List, Amazon S3, published 2026-11-29 ([JSON](https://pricing.us-east-1.amazonaws.com/offers/v1.0/aws/AmazonS3/current/us-east-1/index.json)) |
| S3 PUT, COPY, POST, LIST               | $0.005 per 1,000 requests  | $0.02                                      | same                                                                                                                                                    |
| S3 GET and other requests              | $0.004 per 10,000 requests | under $0.01                                | same                                                                                                                                                    |
| Data transfer out, first 100 GB        | free                       | $0                                         | [S3 pricing](https://aws.amazon.com/s3/pricing/)                                                                                                        |
| **S3 total**                           |                            | **$0.02 to $0.06**                         |                                                                                                                                                         |
| Lightsail bucket, 5 GB, 25 GB transfer | flat                       | $1.00                                      | [Lightsail pricing](https://aws.amazon.com/lightsail/pricing/)                                                                                          |

S3 is effectively free at this size. Object Lock for the fee-basis evidence is not priced here.

## 7. Other AWS items the plan names (Section 4.6)

Source: AWS Price List files, us-east-1: Secrets Manager published 2026-11-25
([JSON](https://pricing.us-east-1.amazonaws.com/offers/v1.0/aws/AWSSecretsManager/current/us-east-1/index.json));
CloudWatch published 2026-11-25
([JSON](https://pricing.us-east-1.amazonaws.com/offers/v1.0/aws/AmazonCloudWatch/current/us-east-1/index.json)).

| Item                                 | Price                  | Volume [ESTIMATE]                           | Monthly |
| ------------------------------------ | ---------------------- | ------------------------------------------- | ------- |
| Secrets Manager secret               | $0.40 per secret-month | 3 (database URL, Hgraph key, Anthropic key) | $1.20   |
| Secrets Manager API calls            | $0.05 per 10,000       | a few hundred                               | $0.00   |
| CloudWatch Logs ingestion (Standard) | $0.50 per GB           | 1 GB                                        | $0.50   |
| CloudWatch Logs storage              | $0.03 per GB-month     | 1 GB                                        | $0.03   |

## 8. Hgraph mirror API

Sources: [hgraph.com/pricing](https://www.hgraph.com/pricing) and
[Hgraph docs: pricing](https://docs.hgraph.com/overview/pricing).

| Plan      | Price (billed annually) | Requests a month                       | Requests a second | Uptime       |
| --------- | ----------------------- | -------------------------------------- | ----------------- | ------------ |
| Free      | $0                      | 250K (pricing page) or 45K (docs page) | 1                 | none stated  |
| Essential | $15.30 a month          | 1M                                     | 5                 | none stated  |
| Developer | $42.50 a month          | 3M                                     | 10                | target 99%   |
| Team      | $297.50 a month         | 25M                                    | 60                | target 99.9% |
| Premium   | from $1,275 a month     | unlimited                              | 250               | "SLA 99.9%+" |

What changed against the plan:

- The page shows **only annual-billed prices**. The plan's "Developer: $50/month" matches $42.50 ÷ 0.85, so $50 is
  probably the monthly-billed price: **[UNVERIFIED]**.
- Developer is now **10 RPS**, not the 6 RPS in Sections 3.4 and 4.6.
- There is no "Startup" plan. The nearest is **Team**: $297.50 a month billed annually (probably $350 monthly
  **[UNVERIFIED]**), 60 RPS, 25M requests.
- The two Hgraph pages disagree on the Free quota (250K against 45K a month): **[UNVERIFIED]** which is current.
- No overage price is published. "Paid plans have soft caps … sustained overage may be metered."
- All plans, including Free, have the GraphQL API. Whether `node_stake` is exposed is still V13 (a).

**Request volume [ESTIMATE].** Snapshot and period detection about 2,100 a month, `health` 4,320, weekly crawl about
4,600 (if it runs on Hgraph), client reads 90 per client. Phase 1–2: about 11,000 a month. Phase 4 at 223 clients:
about 31,000 a month. That fits the Developer quota by a wide margin. The reason to pay is the uptime target and the
rate limit, not the volume.

| Phase | Plan                     | Monthly                                        |
| ----- | ------------------------ | ---------------------------------------------- |
| 1     | Free key (V13 needs one) | $0                                             |
| 2–4   | Developer                | $42.50 (annual) or $50 (monthly, [UNVERIFIED]) |

## 9. Reown (WalletConnect) project

Sources: [Reown pricing](https://reown.com/pricing);
[Reown docs: Starter](https://docs.reown.com/appkit/paid-plans/starter).

| Plan    | Price                         | MAUs                    | RPC calls a month       | Projects  | At the limit          |
| ------- | ----------------------------- | ----------------------- | ----------------------- | --------- | --------------------- |
| Starter | $0                            | 500                     | 2.5M                    | 1         | project is **paused** |
| Pro     | $89 a month or $890 a year    | 7,500, then $0.05 each  | 5M, then $1 per 100K    | 3         | uncapped overage      |
| Growth  | $350 a month or $3,500 a year | 15,000, then $0.05 each | 12.5M, then $1 per 100K | unlimited | uncapped overage      |

- How Reown counts an MAU (for example, one wallet connection) is not defined on either page: **[UNVERIFIED]**.
- The free checker takes an account ID and needs no wallet connection (Section 3.8), so only holders who move or
  approve an allowance should count [ESTIMATE].

| Phase | Users connecting a wallet [ESTIMATE]  | Plan                        | Monthly                  |
| ----- | ------------------------------------- | --------------------------- | ------------------------ |
| 1     | builder only (V1 spike)               | Starter                     | $0                       |
| 2–3   | ≥10 beta holders                      | Starter                     | $0                       |
| 4     | 56 to 223 paid, plus free-tier movers | Starter while under 500 MAU | $0 (Pro $89 if over 500) |

A paused project would stop the move button for every user. Watch the MAU count before launch.

## 10. Hedera network fees

Source: [Hedera docs: mainnet fees](https://docs.hedera.com/hedera/networks/mainnet/fees), fetched 2026-12-06. Fees
are set in USD and paid in HBAR at the live exchange rate.

| Transaction                               | Base fee (USD) | HBAR at $0.0446 | Payer                           |
| ----------------------------------------- | -------------- | --------------- | ------------------------------- |
| ConsensusSubmitMessage (HCS message)      | $0.0008        | 0.0179          | Agent                           |
| ConsensusCreateTopic, no custom fee       | $0.01          | 0.224           | Agent                           |
| CryptoCreate (agent account)              | $0.05          | 1.121           | Agent                           |
| CryptoUpdate (stake move, key list)       | $0.00022       | 0.00493         | Holder (move); agent (key list) |
| CryptoTransfer (fee pull, payout trigger) | $0.0001        | 0.00224         | Agent                           |
| CryptoApproveAllowance                    | $0.05          | 1.121           | Holder                          |
| ScheduleCreate (optional path)            | $0.01          | 0.224           | Agent                           |

- These are **base** fees. Under the HIP-1261 model, extras are added for extra signatures, keys and bytes
  ([fee model](https://docs.hedera.com/learn/core-concepts/fee-model.md)). The fee-model page says 1 signature and
  1 key are included, and only **100 message bytes** are included for an HCS message on a topic without custom fees.
  The USD price of each extra on mainnet: **[UNVERIFIED]**. V2 already plans to read `charged_tx_fee` for an extra
  signature.
- Measured: the HCS message in this repo's fixture
  (`hcs-transaction-0.0.256009-1796486487-036000682.json`, a mirror-monitor ping) was charged 620,999 tinybar,
  about **$0.00028**. That matches the plan's measured median of about $0.0003 (Section 2.1). The plan keeps $0.0008
  as the budget.

| Phase | Agent's Hedera spend a month [ESTIMATE]                                                  | Monthly               |
| ----- | ---------------------------------------------------------------------------------------- | --------------------- |
| 1     | about 90 HCS messages; one-off topic create $0.01, account create $0.05, key-list update | $0.07 + one-off $0.06 |
| 2–3   | up to about 1,600 HCS messages (fixed + decisions)                                       | $0.07 to $1.28        |
| 4     | same, plus 2 transfers per paid client                                                   | $1.29 to $1.32        |

## 11. Total monthly run-rate

Baseline: the all-AWS stack the plan assumes (EC2 t4g.small, RDS db.t4g.micro, S3, Secrets Manager, CloudWatch),
Hgraph Developer billed annually, Reown Starter. Rounded to the cent.

| Line                                                    | Phase 1    | Phase 2     | Phase 3              | Phase 4 (56 to 223 paid) |
| ------------------------------------------------------- | ---------- | ----------- | -------------------- | ------------------------ |
| Host: EC2 t4g.small + IPv4 + 20 GB EBS                  | $17.51     | $17.51      | $17.51               | $17.51                   |
| Postgres: RDS db.t4g.micro + 20 GB                      | $13.98     | $13.98      | $13.98               | $13.98                   |
| S3 archive                                              | $0.02      | $0.06       | $0.06                | $0.06                    |
| Secrets Manager + CloudWatch Logs                       | $1.73      | $1.73       | $1.73                | $1.73                    |
| AWS KMS (2 keys + requests)                             | $2.07      | $2.11       | $2.11                | $2.13                    |
| CloudTrail                                              | $0.01      | $0.01       | $0.01                | $0.01                    |
| Hgraph                                                  | $0         | $42.50      | $42.50               | $42.50                   |
| Reown                                                   | $0         | $0          | $0                   | $0                       |
| Hedera fees paid by the agent                           | $0.07      | $1.28       | $1.28                | $1.32                    |
| Variable per client, $0.01 to $0.06 (Section 7.2)       | $0         | $0          | $0.10 to $0.60       | $0.56 to $13.38          |
| **Subtotal**                                            | **$35.39** | **$79.18**  | **$79.28 to $79.78** | **$79.80 to $92.62**     |
| LLM global cap (Section 3.5, a ceiling, not a forecast) | $0         | ≤ $60       | ≤ $60                | ≤ $60                    |
| **Total with the LLM cap reached**                      | **$35.39** | **$139.18** | **$139.78**          | **$152.62**              |

Adjustments:

- Hgraph billed monthly instead of annually: add about $7.50 from Phase 2 ([UNVERIFIED] price).
- V11 test keys still billing in Phase 1: add up to $2.00.
- Reown over 500 MAU: add $89 (Pro).
- One-off in Phase 1: about $0.06 of HBAR for the topic and the agent account.

**Cheaper host and database stacks, for comparison** (host + Postgres + object storage only; replaces the first three
rows, which total $31.55 on AWS):

| Stack                                                    | Monthly | Trade-off                                                                                               |
| -------------------------------------------------------- | ------- | ------------------------------------------------------------------------------------------------------- |
| Lightsail 2 GB + Lightsail DB 1 GB + Lightsail bucket    | $28.00  | The 1 GB database is not encrypted. With the encrypted 2 GB database: $43.00.                           |
| Fly.io 2 × 1 GB + Fly MPG Developer + S3                 | $17.46  | 256 MB database. With MPG Basic (HA): $51.74. KMS needs an IAM access key.                              |
| Hetzner CPX12 (EU) with Postgres on the same server + S3 | $13.01  | Self-managed database and backups. Ordering was unavailable on 2026-12-06. KMS needs an IAM access key. |
| Hetzner CPX12 (EU) + Neon Launch + S3                    | $32.71  | Managed database, KMS needs an IAM access key.                                                          |

**What this fills in the plan.** Section 7.3 said "Known monthly fixed cost: about $50–110, plus the unresearched
items." With hosting, KMS, CloudTrail, object storage and Reown now priced, the fixed run-rate is about **$79 a month**
from Phase 2 on (all-AWS baseline), plus LLM spend up to the $60 cap. Still not priced: the email or notification
provider, IP geolocation, legal opinions and the security review.

## Items left [UNVERIFIED]

1. Whether KMS keys scheduled for deletion are billed during the waiting period.
2. That KMS `Sign` and `GetPublicKey` are CloudTrail management events (free in the first trail).
3. The us-east-1 EBS gp3 rate ($0.08 is the EBS page's unnamed-region example).
4. The 20 GB RDS minimum storage size.
5. Hetzner's official price-adjustment page (404) and whether Hetzner offers managed Postgres.
6. Neon's minimum compute size of 0.25 CU.
7. Hgraph monthly-billed prices ($50 Developer, $350 Team inferred from the annual prices), and the Free quota (250K or
   45K).
8. How Reown counts an MAU.
9. The mainnet USD price of HIP-1261 extras (extra signatures, keys, HCS message bytes over 100).
