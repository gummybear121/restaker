/**
 * Test support: an in-memory testnet for the V2/V7/V8 stage tests. It serves mirror JSON in the shapes
 * of the real testnet responses in testnet-fixtures.ts (same fields, same encodings), and a Chain that
 * applies transactions with configurable network behaviour: whether 0-value entries trigger payouts,
 * and which reading of the switch day holds. Rewards follow @restaker/core's accountReward. No network.
 */
import { Buffer } from "node:buffer";
import type { Transaction } from "@hiero-ledger/sdk";
import {
  accountReward,
  parseMirrorJson,
  periodOf,
  periodStartSeconds,
  stringifyMirrorJson,
  wholeHbar,
} from "@restaker/core";
import { Mirror, PUBLIC_TESTNET_MIRROR } from "@restaker/hedera";
import type { Chain, SubmitOutcome } from "./chain.ts";
import { TestnetMirror } from "./mirror.ts";
import { EXCHANGE_RATE, NODES, NOT_FOUND, STAKE } from "./testnet-fixtures.ts";
import { describeTx, type TxSummary } from "./tx.ts";

interface SimAccount {
  id: string;
  balance: bigint;
  node: number | null;
  /** stakePeriodStart, or null when not staked. */
  start: number | null;
  memo: string;
  created: string;
  /** Under the old-node reading: day D still owed at the old node's rate. */
  switchDay?: { node: number; period: number };
}

export interface FakeTestnetOptions {
  funder: string;
  now: Date;
  /** Whether a 0-value transfer entry triggers the account's payout (V7). Default true. */
  zeroValueTriggers?: boolean;
  /** Whether the old node pays the switch day (V8's non-code reading). Default false. */
  oldNodePaysSwitchDay?: boolean;
  /** Rate for node and period. Default: 458 for nodes 0–2, 455 for the others (testnet, 2026-12-06). */
  rate?: (nodeId: number, period: number) => bigint;
  /** charged_tx_fee. Default: 400,000 + 50,000 per signature (tinybar). */
  fee?: (s: TxSummary) => bigint;
  /** A precheck status to refuse a transaction with, or undefined to accept it. */
  precheck?: (s: TxSummary) => string | undefined;
}

const ts = (seconds: number, nanos = 0) => `${seconds}.${String(nanos).padStart(9, "0")}`;

export class FakeTestnet {
  now: Date;
  readonly opts: FakeTestnetOptions;
  readonly accounts = new Map<string, SimAccount>();
  readonly records = new Map<string, string>();
  readonly sent: TxSummary[] = [];
  /** Hide transaction records from the mirror (ingestion lag). */
  mirrorLagging = false;
  /** /network/stake shows a period this many days old (snapshot not ingested yet). */
  stakePeriodLag = 0;
  /** The next submit reaches consensus, then the client loses the connection. */
  dropNextResponse = false;
  readonly requests: string[] = [];
  private nextAccount = 7_000_001;
  private seq = 0;

  constructor(opts: FakeTestnetOptions) {
    this.opts = opts;
    this.now = opts.now;
    this.accounts.set(opts.funder, {
      id: opts.funder,
      balance: 1_000_000_000_000n,
      node: null,
      start: null,
      memo: "",
      created: ts(1_790_000_000),
    });
  }

  get period(): number {
    return periodOf(Math.floor(this.now.getTime() / 1000));
  }

  at(iso: string): this {
    this.now = new Date(iso);
    return this;
  }

  rate(nodeId: number, period: number): bigint {
    return this.opts.rate ? this.opts.rate(nodeId, period) : nodeId <= 2 ? 458n : 455n;
  }

  account(id: string): SimAccount {
    const a = this.accounts.get(id);
    if (!a) throw new Error(`no account ${id}`);
    return a;
  }

  mirror(): TestnetMirror {
    return new TestnetMirror(
      new Mirror([PUBLIC_TESTNET_MIRROR], { fetch: this.fetch, retry: { maxAttempts: 1 } }),
    );
  }

  /** What the network would pay `a` if a payout triggered now; `commit` applies it. */
  private reward(a: SimAccount, q: number, commit: boolean): bigint {
    const node = a.node;
    if (node === null || a.start === null) return 0n;
    let amount = accountReward({
      currentPeriod: q,
      stakePeriodStart: a.start,
      totalStake: a.balance,
      rateFor: (p) => this.rate(node, p),
    });
    const owed = a.switchDay;
    if (owed && q > owed.period) amount += wholeHbar(a.balance) * this.rate(owed.node, owed.period);
    if (commit) {
      if (owed && q > owed.period) delete a.switchDay;
      if (q - 1 > a.start) a.start = q - 1;
    }
    return amount;
  }

  readonly fetch: typeof fetch = async (input) => {
    const url = new URL(String(input));
    const path = `${url.pathname}${url.search}`;
    this.requests.push(path);
    const ok = (body: string) =>
      new Response(body, { status: 200, headers: { "content-type": "application/json" } });
    if (path === "/api/v1/network/stake") {
      const q = this.period - this.stakePeriodLag;
      return ok(
        STAKE.replace(
          /"staking_period":\{[^}]*\}/,
          `"staking_period":{"from":"${ts(periodStartSeconds(q))}","to":"${ts(periodStartSeconds(q + 1))}"}`,
        ),
      );
    }
    if (path === "/api/v1/network/nodes?limit=25") {
      const q = this.period;
      const page = parseMirrorJson(NODES) as { nodes: Record<string, unknown>[] };
      for (const n of page.nodes) {
        const id = Number(n["node_id"]);
        n["reward_rate_start"] = this.rate(id, q - 1);
        n["staking_period"] = { from: ts(periodStartSeconds(q)), to: ts(periodStartSeconds(q + 1)) };
      }
      return ok(stringifyMirrorJson(page));
    }
    if (path === "/api/v1/network/exchangerate") return ok(EXCHANGE_RATE);
    const acct = /^\/api\/v1\/accounts\/(\d+\.\d+\.\d+)\?transactions=false$/.exec(path);
    if (acct?.[1]) {
      const a = this.accounts.get(acct[1]);
      if (!a) return new Response(NOT_FOUND, { status: 404 });
      const pending = this.reward(a, this.period, false);
      return ok(
        `{"account":"${a.id}","alias":null,"auto_renew_period":7776000,"balance":{"balance":${a.balance},"timestamp":"${ts(Math.floor(this.now.getTime() / 1000))}","tokens":[]},"created_timestamp":"${a.created}","decline_reward":false,"deleted":false,"ethereum_nonce":0,"evm_address":"0x0000000000000000000000000000000000000000","expiry_timestamp":null,"key":{"_type":"ED25519","key":"00"},"max_automatic_token_associations":0,"memo":${JSON.stringify(a.memo)},"pending_reward":${pending},"receiver_sig_required":false,"staked_account_id":null,"staked_node_id":${a.node ?? "null"},"stake_period_start":${a.start === null ? "null" : `"${ts(periodStartSeconds(a.start))}"`},"transactions":[],"links":{"next":null}}`,
      );
    }
    const tx = /^\/api\/v1\/transactions\/([\d.]+-\d+-\d+)$/.exec(path);
    if (tx?.[1]) {
      const rec = this.mirrorLagging ? undefined : this.records.get(tx[1]);
      return rec ? ok(rec) : new Response(NOT_FOUND, { status: 404 });
    }
    return new Response(NOT_FOUND, { status: 404 });
  };

  chain(): Chain {
    return { submit: (tx) => this.submit(tx), close: () => undefined };
  }

  private async submit(tx: Transaction): Promise<SubmitOutcome> {
    const s = describeTx(tx);
    this.sent.push(s);
    if (this.records.has(s.transactionId))
      return { status: "DUPLICATE_TRANSACTION", reachedConsensus: false };
    const refused = this.opts.precheck?.(s);
    if (refused) return { status: refused, reachedConsensus: false };

    this.now = new Date(this.now.getTime() + 2_000);
    this.seq += 1;
    const consensus = ts(Math.floor(this.now.getTime() / 1000), this.seq);
    const q = this.period;
    const fee = this.opts.fee ? this.opts.fee(s) : 400_000n + 50_000n * BigInt(s.signers.length);
    const payer = this.account(s.payer);
    const transfers = new Map<string, bigint>();
    const move = (id: string, amount: bigint) => transfers.set(id, (transfers.get(id) ?? 0n) + amount);
    const touched = new Set<SimAccount>([payer]);
    let name = "UNKNOWN";
    let entity: string | null = null;
    const apply: (() => void)[] = [];

    if (s.kind === "CryptoTransfer") {
      name = "CRYPTOTRANSFER";
      for (const t of s.transfers ?? []) {
        const a = this.account(t.account);
        const amount = BigInt(t.amount);
        if (amount !== 0n || this.opts.zeroValueTriggers !== false) touched.add(a);
        apply.push(() => {
          a.balance += amount;
          if (amount !== 0n) move(a.id, amount);
        });
      }
    } else if (s.kind === "CryptoCreateAccount" && s.create) {
      name = "CRYPTOCREATEACCOUNT";
      const id = `0.0.${this.nextAccount++}`;
      entity = id;
      const c = s.create;
      apply.push(() => {
        const initial = BigInt(c.initialBalanceTinybar);
        payer.balance -= initial;
        move(payer.id, -initial);
        move(id, initial);
        this.accounts.set(id, {
          id,
          balance: initial,
          node: c.stakedNodeId,
          start: c.stakedNodeId === null ? null : q,
          memo: c.accountMemo,
          created: consensus,
        });
      });
    } else if (s.kind === "CryptoUpdateAccount" && s.update) {
      name = "CRYPTOUPDATEACCOUNT";
      const u = s.update;
      const a = this.account(u.account);
      entity = a.id;
      touched.add(a);
      apply.push(() => {
        if (u.accountMemo !== null) a.memo = u.accountMemo;
        if (u.stakedNodeId !== null && u.stakedNodeId !== a.node) {
          if (this.opts.oldNodePaysSwitchDay && a.node !== null) a.switchDay = { node: a.node, period: q };
          a.node = u.stakedNodeId;
          a.start = q;
        }
      });
    }

    const rewards: { account: string; amount: bigint }[] = [];
    for (const a of touched) {
      const amount = this.reward(a, q, true);
      if (amount > 0n) rewards.push({ account: a.id, amount });
    }
    for (const f of apply) f();
    for (const r of rewards) {
      this.account(r.account).balance += r.amount;
      move("0.0.800", -r.amount);
      move(r.account, r.amount);
    }
    payer.balance -= fee;
    move("0.0.802", fee);
    move(payer.id, -fee);

    const list = [...transfers]
      .filter(([, amount]) => amount !== 0n)
      .sort(([a], [b]) => Number(a.split(".")[2]) - Number(b.split(".")[2]))
      .map(([account, amount]) => `{"account":"${account}","amount":${amount},"is_approval":false}`);
    const [, vs, vn] = /^[\d.]+-(\d+)-(\d+)$/.exec(s.transactionId) ?? [];
    this.records.set(
      s.transactionId,
      `{"transactions":[{"batch_key":null,"bytes":null,"charged_tx_fee":${fee},"consensus_timestamp":"${consensus}","entity_id":${entity ? `"${entity}"` : "null"},"high_volume":false,"high_volume_pricing_multiplier":0,"max_fee":"${s.maxFeeTinybar}","max_custom_fees":[],"memo_base64":"${Buffer.from(s.memo).toString("base64")}","name":"${name}","nft_transfers":[],"node":"${s.nodeAccountIds[0]}","nonce":0,"parent_consensus_timestamp":null,"result":"SUCCESS","scheduled":false,"staking_reward_transfers":[${rewards.map((r) => `{"account":"${r.account}","amount":${r.amount}}`).join(",")}],"token_transfers":[],"transaction_hash":"AAAA","transaction_id":"${s.transactionId}","transfers":[${list.join(",")}],"valid_duration_seconds":"${s.validDurationSeconds}","valid_start_timestamp":"${vs}.${vn}"}]}`,
    );
    if (this.dropNextResponse) {
      this.dropNextResponse = false;
      throw new Error("socket hang up");
    }
    return { status: "SUCCESS", reachedConsensus: true };
  }
}
