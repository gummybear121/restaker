/**
 * V14 harness: short staking periods on a LOCAL network (hedera-local multi-node, or Solo).
 *
 * Usage:
 *   tsx src/verification/v14/main.ts --mirror http://127.0.0.1:5551 \
 *     --node 127.0.0.1:50211=0.0.3 --node 127.0.0.1:51211=0.0.4 [--periods 35] [--out <dir>]
 *
 * 1. Reads 0.0.121, merges staking.periodMins=1, startThreshold=0, a low maxStake and a low
 *    rewardBalanceThreshold, FileUpdates it as 0.0.2 and reads it back.
 * 2. Funds 0.0.800 to 10 × the threshold, so b = 1 and R is exact.
 * 3. Creates A (800 HBAR) and B (700 HBAR) staked to node a and C (500 HBAR) staked to node b,
 *    with maxStake 1,000 HBAR: node a is over its cap, node b is not.
 * 4. Each period: sends a heartbeat transfer (a period only ends when a transaction arrives),
 *    reads /network/stake and /network/nodes, and checks every node's published rate and R.
 *    Every 5 periods it triggers a payout for A, B and C (operator → account, 1 tinybar) and
 *    checks paidStakingRewards against accountReward. At period 15, B switches to node b.
 * 5. Writes all raw mirror responses, transaction ids and checks to <out>/v14-<time>.json.
 *
 * Local only: every host must be a loopback address, and the operator is hedera-local's published
 * genesis key (or V14_OPERATOR_KEY). The accounts' keys are generated per run and never saved.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  AccountCreateTransaction,
  AccountId,
  AccountInfoQuery,
  AccountUpdateTransaction,
  Client,
  FileAppendTransaction,
  FileContentsQuery,
  FileUpdateTransaction,
  Hbar,
  PrivateKey,
  type Timestamp,
  type TransactionResponse,
  TransferTransaction,
} from "@hiero-ledger/sdk";
import {
  DEFAULT_STAKING_CONFIG,
  type Snapshot,
  type StakingConfig,
  TINYBARS_PER_HBAR,
  stringifyMirrorJson,
} from "@restaker/core";
import {
  type NetworkRateCheck,
  type NodeRateCheck,
  type PayoutCheck,
  type PayoutObservation,
  buildShortSnapshot,
  checkNetworkRate,
  checkNodeRates,
  checkPayout,
  rateTable,
  shortPeriodOf,
  v14Verdict,
} from "./compare.ts";
import {
  decodeConfigList,
  encodeConfigList,
  mergeSettings,
  missingSettings,
  v14Settings,
} from "./properties.ts";

/** hedera-local's published dev genesis key for 0.0.2 (README / .env RELAY_OPERATOR_KEY_MAIN). Local only. */
const LOCAL_GENESIS_KEY =
  "302e020100300506032b65700422042091132178e72057a1d7528025956fe39b0b847f200ab59b2fdd367017f3087137";
const HBAR = TINYBARS_PER_HBAR;
const PERIOD_MINS = 1;
const MAX_STAKE = 1_000n * HBAR;
const REWARD_BALANCE_THRESHOLD = 1_000_000n * HBAR;
const PAYOUT_EVERY = 5;
const SWITCH_AT = 15;
const FILE_CHUNK = 4_000;

function parseArgs(argv: string[]) {
  const nodes: Record<string, string> = {};
  let mirror = "";
  let periods = 35;
  let out = join(homedir(), ".restaker", "verification");
  for (let i = 0; i < argv.length; i++) {
    const v = argv[i + 1] ?? "";
    if (argv[i] === "--mirror") mirror = v.replace(/\/$/, "");
    else if (argv[i] === "--periods") periods = Number(v);
    else if (argv[i] === "--out") out = v;
    else if (argv[i] === "--node") {
      const [addr, id] = v.split("=");
      if (!addr || !id) throw new Error(`--node wants host:port=0.0.N, got ${v}`);
      nodes[addr] = id;
    } else continue;
    i++;
  }
  if (!mirror || Object.keys(nodes).length < 2) {
    throw new Error(
      "usage: main.ts --mirror <url> --node <host:port=0.0.N> --node <…> [--periods 35] [--out dir]",
    );
  }
  if (!Number.isInteger(periods) || periods < 31)
    throw new Error("--periods must be ≥ 31 (30 checked periods)");
  const loopback = (host: string) => /^(127\.\d+\.\d+\.\d+|localhost|\[::1\])$/.test(host);
  if (!loopback(new URL(mirror).hostname)) throw new Error(`refusing non-local mirror ${mirror}`);
  for (const addr of Object.keys(nodes)) {
    const host = addr.slice(0, addr.lastIndexOf(":"));
    if (!loopback(host)) throw new Error(`refusing non-local node ${addr}`);
  }
  return { mirror, nodes, periods, out };
}

const args = parseArgs(process.argv.slice(2));
const operatorId = AccountId.fromString("0.0.2");
const operatorKey = PrivateKey.fromStringDer(process.env["V14_OPERATOR_KEY"] ?? LOCAL_GENESIS_KEY);
const client = Client.forNetwork(args.nodes).setOperator(operatorId, operatorKey);
const nodeAccountIds = Object.values(args.nodes);
/** node_id = account num − 3 on hedera-local and Solo (0.0.3 is node 0). */
const nodeIds = nodeAccountIds.map((id) => Number(id.split(".")[2]) - 3);
const [nodeA, nodeB] = nodeIds as [number, number];

const config: StakingConfig = {
  ...DEFAULT_STAKING_CONFIG,
  periodMins: PERIOD_MINS,
  startThreshold: 0n,
  maxStake: MAX_STAKE,
  rewardBalanceThreshold: REWARD_BALANCE_THRESHOLD,
};

const evidence: {
  startedAt: string;
  args: typeof args;
  transactions: { what: string; id: string; period?: number }[];
  properties?: { before: unknown; after: unknown };
  mirror: { period: number; stake: string; nodes: string[] }[];
  nodeChecks: NodeRateCheck[];
  networkChecks: NetworkRateCheck[];
  payouts: PayoutCheck[];
  verdict?: ReturnType<typeof v14Verdict>;
  error?: string;
} = {
  startedAt: new Date().toISOString(),
  args,
  transactions: [],
  mirror: [],
  nodeChecks: [],
  networkChecks: [],
  payouts: [],
};

const tinybars = (h: Hbar): bigint => BigInt(h.toTinybars().toString());
const periodOfTs = (t: Timestamp): number => shortPeriodOf(Number(t.seconds.toString()), PERIOD_MINS);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function mirrorText(path: string): Promise<string> {
  const res = await fetch(`${args.mirror}${path}`);
  if (!res.ok) throw new Error(`${path}: HTTP ${res.status}`);
  return res.text();
}

async function readSnapshot(): Promise<{ snapshot: Snapshot; stake: string; nodes: string[] }> {
  const stake = await mirrorText("/api/v1/network/stake");
  const nodes: string[] = [];
  let next: string | null = "/api/v1/network/nodes?limit=25";
  while (next) {
    const text = await mirrorText(next);
    nodes.push(text);
    next = (JSON.parse(text) as { links: { next: string | null } }).links.next;
  }
  return { snapshot: buildShortSnapshot(stake, nodes, PERIOD_MINS), stake, nodes };
}

async function heartbeat(): Promise<void> {
  // 1 tinybar to 0.0.800: any transaction in a new period makes the network close the old one.
  await (
    await new TransferTransaction()
      .addHbarTransfer(operatorId, Hbar.fromTinybars(-1))
      .addHbarTransfer("0.0.800", Hbar.fromTinybars(1))
      .execute(client)
  ).getReceipt(client);
}

async function configure(): Promise<void> {
  const before = decodeConfigList(await new FileContentsQuery().setFileId("0.0.121").execute(client));
  const wanted = v14Settings({
    periodMins: PERIOD_MINS,
    maxStake: MAX_STAKE,
    rewardBalanceThreshold: REWARD_BALANCE_THRESHOLD,
  });
  const bytes = encodeConfigList(mergeSettings(before, wanted));
  const update = await new FileUpdateTransaction()
    .setFileId("0.0.121")
    .setContents(bytes.subarray(0, FILE_CHUNK))
    .execute(client);
  await update.getReceipt(client);
  evidence.transactions.push({ what: "FileUpdate 0.0.121", id: update.transactionId.toString() });
  for (let at = FILE_CHUNK; at < bytes.length; at += FILE_CHUNK) {
    const append = await new FileAppendTransaction()
      .setFileId("0.0.121")
      .setContents(bytes.subarray(at, at + FILE_CHUNK))
      .execute(client);
    await append.getReceipt(client);
    evidence.transactions.push({ what: "FileAppend 0.0.121", id: append.transactionId.toString() });
  }
  const after = decodeConfigList(await new FileContentsQuery().setFileId("0.0.121").execute(client));
  evidence.properties = { before, after };
  const missing = missingSettings(after, wanted);
  if (missing.length) throw new Error(`0.0.121 read-back lacks ${missing.map((s) => s.name).join(", ")}`);

  const fund = await new TransferTransaction()
    .addHbarTransfer(operatorId, Hbar.fromTinybars((-10n * REWARD_BALANCE_THRESHOLD).toString()))
    .addHbarTransfer("0.0.800", Hbar.fromTinybars((10n * REWARD_BALANCE_THRESHOLD).toString()))
    .execute(client);
  await fund.getReceipt(client);
  evidence.transactions.push({ what: "fund 0.0.800", id: fund.transactionId.toString() });
}

interface Staker {
  name: string;
  key: PrivateKey;
  id: AccountId;
  nodeId: number;
  previousNodeId?: number;
  switchPeriod?: number;
  /** Balance before the first change in a period, by period. */
  firstChangeIn: Map<number, bigint>;
}

async function createStaker(name: string, hbar: bigint, nodeId: number): Promise<Staker> {
  const key = PrivateKey.generateED25519();
  const resp = await new AccountCreateTransaction()
    .setKeyWithoutAlias(key.publicKey)
    .setInitialBalance(Hbar.fromTinybars((hbar * HBAR).toString()))
    .setStakedNodeId(nodeId)
    .execute(client);
  const receipt = await resp.getReceipt(client);
  if (!receipt.accountId) throw new Error(`no account id for ${name}`);
  evidence.transactions.push({ what: `create ${name} → node ${nodeId}`, id: resp.transactionId.toString() });
  return { name, key, id: receipt.accountId, nodeId, firstChangeIn: new Map() };
}

/**
 * Reads the account's stake state, runs `send` (a transaction that touches the account and so
 * pays its pending reward), and returns what the network paid, for checkPayout.
 */
async function observePayout(
  s: Staker,
  what: string,
  send: () => Promise<TransactionResponse>,
): Promise<PayoutObservation> {
  const info = await new AccountInfoQuery().setAccountId(s.id).execute(client);
  const startTs = info.stakingInfo?.stakePeriodStart;
  if (!startTs) throw new Error(`${s.name} has no stakePeriodStart`);
  const stakePeriodStart = periodOfTs(startTs);
  const balance = tinybars(info.balance);
  const nodeId = s.nodeId;
  const resp = await send();
  const record = await resp.getRecord(client);
  const triggerPeriod = periodOfTs(record.consensusTimestamp);
  const paid = record.paidStakingRewards
    .filter((t) => t.accountId.toString() === s.id.toString())
    .reduce((sum, t) => sum + tinybars(t.amount), 0n);
  const stakeAtStart = s.firstChangeIn.get(stakePeriodStart + 1);
  if (!s.firstChangeIn.has(triggerPeriod)) s.firstChangeIn.set(triggerPeriod, balance);
  const id = resp.transactionId.toString();
  evidence.transactions.push({ what: `${what} ${s.name}`, id, period: triggerPeriod });
  return {
    accountId: s.id.toString(),
    nodeId,
    transactionId: id,
    triggerPeriod,
    stakePeriodStart,
    totalStake: balance,
    ...(stakeAtStart !== undefined ? { stakeAtStartOfLastRewardedPeriod: stakeAtStart } : {}),
    ...(s.switchPeriod !== undefined && s.switchPeriod === stakePeriodStart
      ? { switchPeriod: s.switchPeriod }
      : {}),
    observed: paid,
  };
}

/** 1 tinybar from the operator (who pays the fee): the account's only balance change is the reward. */
const triggerPayout = (s: Staker) =>
  observePayout(s, "payout", () =>
    new TransferTransaction()
      .addHbarTransfer(operatorId, Hbar.fromTinybars(-1))
      .addHbarTransfer(s.id, Hbar.fromTinybars(1))
      .execute(client),
  );

/** Changing stakedNodeId pays what the old node owes and restarts stakePeriodStart at this period. */
async function switchNode(s: Staker, to: number): Promise<PayoutObservation> {
  const obs = await observePayout(s, `switch → node ${to}`, async () =>
    (
      await new AccountUpdateTransaction()
        .setAccountId(s.id)
        .setStakedNodeId(to)
        .freezeWith(client)
        .sign(s.key)
    ).execute(client),
  );
  s.previousNodeId = s.nodeId;
  s.nodeId = to;
  s.switchPeriod = obs.triggerPeriod;
  return obs;
}

function save(): string {
  mkdirSync(args.out, { recursive: true });
  const file = join(args.out, `v14-${evidence.startedAt.replace(/[:.]/g, "-")}.json`);
  writeFileSync(file, stringifyMirrorJson(evidence));
  return file;
}

try {
  await configure();
  const stakers = [
    await createStaker("A", 800n, nodeA),
    await createStaker("B", 700n, nodeA),
    await createStaker("C", 500n, nodeB),
  ];
  const observations: PayoutObservation[] = [];
  const snapshots: Snapshot[] = [];
  let seen = 0;
  while (seen < args.periods) {
    await heartbeat();
    const { snapshot, stake, nodes } = await readSnapshot();
    const last = snapshots.at(-1);
    if (!last || snapshot.period > last.period) {
      snapshots.push(snapshot);
      evidence.mirror.push({ period: snapshot.period, stake, nodes });
      if (last && snapshot.period === last.period + 1) {
        evidence.nodeChecks.push(...checkNodeRates(last, snapshot, nodeIds, config));
        evidence.networkChecks.push(checkNetworkRate(snapshot, config));
      }
      seen++;
      console.log(`period ${snapshot.period}: R ${snapshot.previousRate}, ${seen}/${args.periods}`);
      if (seen === SWITCH_AT) observations.push(await switchNode(stakers[1] as Staker, nodeB));
      if (seen % PAYOUT_EVERY === 0) for (const s of stakers) observations.push(await triggerPayout(s));
    }
    await sleep(10_000);
  }
  // Payouts are checked last, once the rates for every period they span are published.
  const rates = rateTable(snapshots);
  const byAccount = new Map(stakers.map((s) => [s.id.toString(), s]));
  evidence.payouts = observations.map((o) =>
    checkPayout(
      o,
      rates,
      config,
      o.switchPeriod !== undefined ? byAccount.get(o.accountId)?.previousNodeId : undefined,
    ),
  );
  evidence.verdict = v14Verdict(evidence.nodeChecks, evidence.networkChecks, evidence.payouts);
  console.log(`V14 ${evidence.verdict.pass ? "PASS" : "FAIL"}`, evidence.verdict);
} catch (e) {
  evidence.error = e instanceof Error ? (e.stack ?? e.message) : String(e);
  console.error(evidence.error);
  process.exitCode = 1;
} finally {
  console.log(`evidence → ${save()}`);
  client.close();
}
