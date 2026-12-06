/**
 * Test support: an in-memory testnet for the end-to-end harness. It decodes each submitted transaction
 * as the network would (Transaction.fromBytes), checks the signatures that matter (payer, updated
 * account, allowance owner, topic submit key), applies creates, stake moves, transfers (approved
 * debits through HIP-336 allowances), allowance approvals, topic creates and topic messages, and serves
 * the mirror REST shapes the harness and the product code read. Staking rewards are not simulated:
 * accounts staked today have nothing pending, as on the real testnet. No network.
 */
import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import {
  AccountAllowanceApproveTransaction,
  AccountCreateTransaction,
  AccountUpdateTransaction,
  PublicKey,
  TopicCreateTransaction,
  TopicMessageSubmitTransaction,
  Transaction,
  TransferTransaction,
  type Key,
} from "@hiero-ledger/sdk";
import { parseMirrorJson, periodOf, periodStartSeconds, stringifyMirrorJson } from "@restaker/core";
import { Mirror, PUBLIC_TESTNET_MIRROR } from "@restaker/hedera";
import type { Chain, SubmitOutcome } from "../testnet-staking/chain.ts";
import { TestnetMirror, mirrorTxId } from "../testnet-staking/mirror.ts";
import { NODES, NOT_FOUND, STAKE } from "../testnet-staking/testnet-fixtures.ts";

export interface FakeTx {
  name: string;
  txId: string;
  payer: string;
  memo: string;
}

export interface FakeE2EOptions {
  funder: string;
  funderKey: PublicKey;
  now: Date;
  /** A precheck status to refuse a submission with (it never reaches consensus). */
  precheck?: (t: FakeTx) => string | undefined;
  /** A consensus result other than SUCCESS (the fee is charged, nothing else happens). */
  fail?: (t: FakeTx) => string | undefined;
  /** Overrides the staked_node_id the mirror shows for an account (undefined: the real one). */
  mirrorStakedNode?: (account: string) => number | null | undefined;
  /** Replaces the memo the mirror lists for account updates (e.g. a move that lost its memo). */
  updateMemoOnMirror?: string;
  /** Charged fee per transaction, tinybar. Default 100,000. */
  fee?: bigint;
}

interface SimAccount {
  id: string;
  key: PublicKey;
  balance: bigint;
  node: number | null;
  start: number | null;
  memo: string;
  created: string;
}

interface UpdateRow {
  account: string;
  consensus: string;
  txId: string;
  result: string;
  memo: string;
}

interface SimTopic {
  id: string;
  submitKey: PublicKey | null;
  adminKey: PublicKey | null;
  memo: string;
  seq: number;
  runningHash: Buffer;
}

const ts = (seconds: number, nanos = 0) => `${seconds}.${String(nanos).padStart(9, "0")}`;

function asPublicKey(k: Key | null): PublicKey | null {
  return k instanceof PublicKey ? k : null;
}

export class FakeE2ETestnet {
  now: Date;
  readonly opts: FakeE2EOptions;
  readonly accounts = new Map<string, SimAccount>();
  /** owner>spender → remaining and granted. */
  readonly allowances = new Map<string, { remaining: bigint; granted: bigint; since: string }>();
  readonly topics = new Map<string, SimTopic>();
  readonly messages = new Map<string, string>();
  readonly records = new Map<string, string>();
  readonly updates: UpdateRow[] = [];
  readonly sent: FakeTx[] = [];
  readonly requests: string[] = [];
  /** The next submission matching this reaches consensus, then the client loses the connection. */
  dropResponse: ((t: FakeTx) => boolean) | undefined;
  /** Hide transaction records from the mirror (ingestion lag). */
  mirrorLagging = false;
  private nextEntity = 8_000_001;
  private seq = 0;

  constructor(opts: FakeE2EOptions) {
    this.opts = opts;
    this.now = opts.now;
    this.accounts.set(opts.funder, {
      id: opts.funder,
      key: opts.funderKey,
      balance: 100_000_000_000n,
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

  account(id: string): SimAccount {
    const a = this.accounts.get(id);
    if (!a) throw new Error(`no account ${id}`);
    return a;
  }

  sentWithMemo(prefix: string): FakeTx[] {
    return this.sent.filter((t) => t.memo.startsWith(prefix));
  }

  mirror(): TestnetMirror {
    return new TestnetMirror(
      new Mirror([PUBLIC_TESTNET_MIRROR], { fetch: this.fetch, retry: { maxAttempts: 1 } }),
    );
  }

  chain(): Chain {
    return {
      submit: (tx) => this.submit(tx),
      nodeAccountIds: () => ["0.0.3", "0.0.4", "0.0.5", "0.0.6", "0.0.7", "0.0.8", "0.0.9"],
      close: () => undefined,
    };
  }

  private accountJson(a: SimAccount): string {
    const override = this.opts.mirrorStakedNode?.(a.id);
    const node = override === undefined ? a.node : override;
    return `{"account":"${a.id}","alias":null,"auto_renew_period":7776000,"balance":{"balance":${a.balance},"timestamp":"${ts(Math.floor(this.now.getTime() / 1000))}","tokens":[]},"created_timestamp":"${a.created}","decline_reward":false,"deleted":false,"ethereum_nonce":0,"evm_address":"0x0000000000000000000000000000000000000000","expiry_timestamp":null,"key":{"_type":"ED25519","key":"${a.key.toStringRaw()}"},"max_automatic_token_associations":0,"memo":${JSON.stringify(a.memo)},"pending_reward":0,"receiver_sig_required":false,"staked_account_id":null,"staked_node_id":${node ?? "null"},"stake_period_start":${a.start === null ? "null" : `"${ts(periodStartSeconds(a.start))}"`},"transactions":[],"links":{"next":null}}`;
  }

  readonly fetch: typeof fetch = async (input) => {
    const url = new URL(String(input));
    const path = `${url.pathname}${url.search}`;
    this.requests.push(path);
    const ok = (body: string) =>
      new Response(body, { status: 200, headers: { "content-type": "application/json" } });
    const notFound = () => new Response(NOT_FOUND, { status: 404 });
    const q = this.period;
    if (path === "/api/v1/network/stake") {
      return ok(
        STAKE.replace(
          /"staking_period":\{[^}]*\}/,
          `"staking_period":{"from":"${ts(periodStartSeconds(q))}","to":"${ts(periodStartSeconds(q + 1))}"}`,
        ),
      );
    }
    if (path === "/api/v1/network/nodes?limit=25") {
      const page = parseMirrorJson(NODES) as { nodes: Record<string, unknown>[] };
      for (const n of page.nodes)
        n["staking_period"] = { from: ts(periodStartSeconds(q)), to: ts(periodStartSeconds(q + 1)) };
      return ok(stringifyMirrorJson(page));
    }
    const acct = /^\/api\/v1\/accounts\/(\d+\.\d+\.\d+)\?transactions=false$/.exec(path);
    if (acct?.[1]) {
      const a = this.accounts.get(acct[1]);
      return a ? ok(this.accountJson(a)) : notFound();
    }
    const allow =
      /^\/api\/v1\/accounts\/(\d+\.\d+\.\d+)\/allowances\/crypto\?spender\.id=(\d+\.\d+\.\d+)&limit=1$/.exec(
        path,
      );
    if (allow?.[1] && allow[2]) {
      const a = this.allowances.get(`${allow[1]}>${allow[2]}`);
      const rows = a
        ? `{"owner":"${allow[1]}","spender":"${allow[2]}","amount":${a.remaining},"amount_granted":${a.granted},"timestamp":{"from":"${a.since}","to":null}}`
        : "";
      return ok(`{"allowances":[${rows}],"links":{"next":null}}`);
    }
    if (
      url.pathname === "/api/v1/transactions" &&
      url.searchParams.get("transactiontype") === "CRYPTOUPDATEACCOUNT"
    ) {
      const account = url.searchParams.get("account.id");
      const from = (url.searchParams.get("timestamp") ?? "gte:0").replace("gte:", "");
      const rows = this.mirrorLagging
        ? []
        : this.updates.filter((u) => u.account === account && Number(u.consensus) >= Number(from));
      const list = rows.map(
        (u) =>
          `{"consensus_timestamp":"${u.consensus}","transaction_id":"${u.txId}","name":"CRYPTOUPDATEACCOUNT","result":"${u.result}","memo_base64":"${Buffer.from(this.opts.updateMemoOnMirror ?? u.memo).toString("base64")}","scheduled":false,"entity_id":"${u.account}"}`,
      );
      return ok(`{"transactions":[${list.join(",")}],"links":{"next":null}}`);
    }
    const tx = /^\/api\/v1\/transactions\/([\d.]+-\d+-\d+)$/.exec(path);
    if (tx?.[1]) {
      const rec = this.mirrorLagging ? undefined : this.records.get(tx[1]);
      return rec ? ok(rec) : notFound();
    }
    const topic = /^\/api\/v1\/topics\/(\d+\.\d+\.\d+)$/.exec(path);
    if (topic?.[1]) {
      const t = this.topics.get(topic[1]);
      if (!t) return notFound();
      const key = (k: PublicKey | null) => (k ? `{"_type":"ED25519","key":"${k.toStringRaw()}"}` : "null");
      return ok(
        `{"topic_id":"${t.id}","admin_key":${key(t.adminKey)},"submit_key":${key(t.submitKey)},"fee_schedule_key":null,"fee_exempt_key_list":[],"custom_fees":{"fixed_fees":[]},"deleted":false,"memo":${JSON.stringify(t.memo)}}`,
      );
    }
    const msg = /^\/api\/v1\/topics\/messages\/(\d+\.\d+)$/.exec(path);
    if (msg?.[1]) {
      const m = this.mirrorLagging ? undefined : this.messages.get(msg[1]);
      return m ? ok(m) : notFound();
    }
    return notFound();
  };

  private async submit(input: Transaction): Promise<SubmitOutcome> {
    const tx = Transaction.fromBytes(input.toBytes());
    const id = tx.transactionId;
    if (!id?.accountId) throw new Error("no transaction ID");
    const txId = mirrorTxId(id.toString());
    const payer = id.accountId.toString();
    const name =
      tx instanceof TransferTransaction
        ? "CRYPTOTRANSFER"
        : tx instanceof AccountCreateTransaction
          ? "CRYPTOCREATEACCOUNT"
          : tx instanceof AccountUpdateTransaction
            ? "CRYPTOUPDATEACCOUNT"
            : tx instanceof AccountAllowanceApproveTransaction
              ? "CRYPTOAPPROVEALLOWANCE"
              : tx instanceof TopicCreateTransaction
                ? "CONSENSUSCREATETOPIC"
                : tx instanceof TopicMessageSubmitTransaction
                  ? "CONSENSUSSUBMITMESSAGE"
                  : "UNKNOWN";
    const info: FakeTx = { name, txId, payer, memo: tx.transactionMemo };
    this.sent.push(info);
    if (this.records.has(txId)) return { status: "DUPLICATE_TRANSACTION", reachedConsensus: false };
    const payerAccount = this.accounts.get(payer);
    if (!payerAccount) return { status: "PAYER_ACCOUNT_NOT_FOUND", reachedConsensus: false };
    if (!payerAccount.key.verifyTransaction(tx))
      return { status: "INVALID_SIGNATURE", reachedConsensus: false };
    const refused = this.opts.precheck?.(info);
    if (refused) return { status: refused, reachedConsensus: false };

    this.now = new Date(this.now.getTime() + 2_000);
    this.seq += 1;
    const consensus = ts(Math.floor(this.now.getTime() / 1000), this.seq);
    const fee = this.opts.fee ?? 100_000n;
    const transfers: { account: string; amount: bigint; approved: boolean }[] = [];
    let entity: string | null = null;
    let result = this.opts.fail?.(info) ?? "SUCCESS";
    const apply: (() => void)[] = [];

    if (result === "SUCCESS" && tx instanceof TransferTransaction) {
      for (const t of tx.hbarTransfersList) {
        const account = t.accountId.toString();
        const a = this.accounts.get(account);
        const amount = BigInt(t.amount.toTinybars().toString());
        if (!a) result = "INVALID_ACCOUNT_ID";
        else if (amount < 0n && t.isApproved) {
          const key = `${account}>${payer}`;
          const allowance = this.allowances.get(key);
          if (!allowance) result = "SPENDER_DOES_NOT_HAVE_ALLOWANCE";
          else if (allowance.remaining < -amount) result = "AMOUNT_EXCEEDS_ALLOWANCE";
          else apply.push(() => void (allowance.remaining += amount));
        } else if (amount < 0n && account !== payer && !a.key.verifyTransaction(tx))
          result = "INVALID_SIGNATURE";
        if (a) {
          apply.push(() => {
            a.balance += amount;
            if (amount !== 0n) transfers.push({ account, amount, approved: t.isApproved && amount < 0n });
          });
        }
      }
    } else if (result === "SUCCESS" && tx instanceof AccountCreateTransaction) {
      const key = asPublicKey(tx.key);
      if (!key) throw new Error("the fake supports single-key accounts only");
      const newId = `0.0.${this.nextEntity++}`;
      entity = newId;
      const initial = BigInt(tx.initialBalance?.toTinybars().toString() ?? "0");
      const staked = tx.stakedNodeId === null ? null : Number(tx.stakedNodeId.toString());
      apply.push(() => {
        payerAccount.balance -= initial;
        transfers.push({ account: payer, amount: -initial, approved: false });
        transfers.push({ account: newId, amount: initial, approved: false });
        this.accounts.set(newId, {
          id: newId,
          key,
          balance: initial,
          node: staked,
          start: staked === null ? null : this.period,
          memo: tx.accountMemo ?? "",
          created: consensus,
        });
      });
    } else if (result === "SUCCESS" && tx instanceof AccountUpdateTransaction) {
      const target = this.account(tx.accountId?.toString() ?? "");
      entity = target.id;
      if (!target.key.verifyTransaction(tx)) result = "INVALID_SIGNATURE";
      apply.push(() => {
        if (tx.stakedNodeId !== null) {
          target.node = Number(tx.stakedNodeId.toString());
          target.start = this.period;
        }
      });
    } else if (result === "SUCCESS" && tx instanceof AccountAllowanceApproveTransaction) {
      for (const a of tx.hbarApprovals) {
        const owner = a.ownerAccountId?.toString() ?? payer;
        const spender = a.spenderAccountId?.toString() ?? "";
        const amount = BigInt(a.amount?.toTinybars().toString() ?? "0");
        if (!this.account(owner).key.verifyTransaction(tx)) result = "INVALID_SIGNATURE";
        apply.push(() =>
          this.allowances.set(`${owner}>${spender}`, {
            remaining: amount,
            granted: amount,
            since: consensus,
          }),
        );
      }
    } else if (result === "SUCCESS" && tx instanceof TopicCreateTransaction) {
      const newId = `0.0.${this.nextEntity++}`;
      entity = newId;
      apply.push(() =>
        this.topics.set(newId, {
          id: newId,
          submitKey: asPublicKey(tx.submitKey),
          adminKey: asPublicKey(tx.adminKey),
          memo: tx.topicMemo ?? "",
          seq: 0,
          runningHash: Buffer.alloc(48),
        }),
      );
    } else if (result === "SUCCESS" && tx instanceof TopicMessageSubmitTransaction) {
      const topicId = tx.topicId?.toString() ?? "";
      entity = topicId;
      const t = this.topics.get(topicId);
      const message = Buffer.from(tx.getMessage() ?? new Uint8Array());
      if (!t) result = "INVALID_TOPIC_ID";
      else if (t.submitKey && !t.submitKey.verifyTransaction(tx)) result = "INVALID_SIGNATURE";
      else
        apply.push(() => {
          t.seq += 1;
          t.runningHash = createHash("sha384").update(t.runningHash).update(message).digest();
          this.messages.set(
            consensus,
            `{"chunk_info":null,"consensus_timestamp":"${consensus}","message":"${message.toString("base64")}","payer_account_id":"${payer}","running_hash":"${t.runningHash.toString("base64")}","running_hash_version":3,"sequence_number":${t.seq},"topic_id":"${topicId}"}`,
          );
        });
    }
    if (result === "SUCCESS") for (const f of apply) f();
    if (name === "CRYPTOUPDATEACCOUNT" && entity)
      this.updates.push({ account: entity, consensus, txId, result, memo: info.memo });
    payerAccount.balance -= fee;
    transfers.push(
      { account: payer, amount: -fee, approved: false },
      { account: "0.0.802", amount: fee, approved: false },
    );

    const list = transfers.map(
      (t) => `{"account":"${t.account}","amount":${t.amount},"is_approval":${t.approved}}`,
    );
    const [, vs, vn] = /^[\d.]+-(\d+)-(\d+)$/.exec(txId) ?? [];
    this.records.set(
      txId,
      `{"transactions":[{"batch_key":null,"bytes":null,"charged_tx_fee":${fee},"consensus_timestamp":"${consensus}","entity_id":${entity ? `"${entity}"` : "null"},"max_fee":"${tx.maxTransactionFee?.toTinybars().toString() ?? "0"}","memo_base64":"${Buffer.from(info.memo).toString("base64")}","name":"${name}","node":"${tx.nodeAccountIds?.[0]?.toString() ?? ""}","nonce":0,"parent_consensus_timestamp":null,"result":"${result}","scheduled":false,"staking_reward_transfers":[],"token_transfers":[],"transaction_hash":"AAAA","transaction_id":"${txId}","transfers":[${list.join(",")}],"valid_duration_seconds":"${tx.transactionValidDuration}","valid_start_timestamp":"${vs}.${vn}"}]}`,
    );
    if (this.dropResponse?.(info)) {
      this.dropResponse = undefined;
      throw new Error("socket hang up");
    }
    return { status: result, reachedConsensus: true };
  }
}
