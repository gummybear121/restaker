/**
 * Read-only access to the public testnet mirror for the V2, V7 and V8 testnet scripts, through the
 * shared Mirror class (retry, then failover). Every read keeps its exact response text, so the state
 * file and the evidence carry the bytes the verdict was computed from. Amounts are parsed losslessly.
 */
import { z } from "zod";
import {
  AccountSchema,
  NetworkNodesPageSchema,
  NetworkStakeSchema,
  parseMirrorJson,
  periodOf,
  mirrorTimestampSeconds,
  type Account,
  type NetworkNode,
  type NetworkStake,
  type Period,
  type RatePerHbar,
} from "@restaker/core";
import {
  AllSourcesFailedError,
  Mirror,
  MirrorHttpError,
  NODES_FIRST_PATH,
  PUBLIC_TESTNET_MIRROR,
  STAKE_PATH,
  accountPath,
  type MirrorOptions,
  type MirrorResponse,
} from "@restaker/hedera";

/** One mirror response as evidence. */
export interface MirrorRead {
  url: string;
  fetchedAt: string;
  text: string;
}

const tinybar = z.bigint();

/** One element of GET /api/v1/transactions/{id} → transactions[] (fields the verdicts use). */
export const TxRecordSchema = z.object({
  transaction_id: z.string(),
  consensus_timestamp: z.string().regex(/^\d+\.\d{9}$/),
  name: z.string(),
  result: z.string(),
  charged_tx_fee: tinybar,
  nonce: z.bigint(),
  scheduled: z.boolean(),
  entity_id: z.string().nullable(),
  parent_consensus_timestamp: z.string().nullable(),
  transfers: z.array(z.object({ account: z.string(), amount: tinybar, is_approval: z.boolean() })),
  staking_reward_transfers: z.array(z.object({ account: z.string(), amount: tinybar })),
});
export type TxRecord = z.infer<typeof TxRecordSchema>;

const TxListSchema = z.object({ transactions: z.array(TxRecordSchema) });

/** GET /api/v1/network/exchangerate (current rate only). */
export const ExchangeRateSchema = z.object({
  current_rate: z.object({
    cent_equivalent: z.bigint(),
    hbar_equivalent: z.bigint(),
    expiration_time: z.bigint(),
  }),
  timestamp: z.string(),
});
export type ExchangeRate = z.infer<typeof ExchangeRateSchema>;

function read(res: MirrorResponse): MirrorRead {
  return { url: res.url, fetchedAt: res.fetchedAt.toISOString(), text: res.text };
}

function isNotFound(err: unknown): boolean {
  if (err instanceof MirrorHttpError) return err.status === 404;
  return (
    err instanceof AllSourcesFailedError &&
    err.errors.length > 0 &&
    err.errors.every((e) => e.error instanceof MirrorHttpError && e.error.status === 404)
  );
}

/**
 * The parent record of a transaction ID: nonce 0 and not scheduled. Child records (nonce > 0) share the
 * ID; staking payouts of the transaction itself are on the parent.
 */
export function parentRecord(text: string): TxRecord | undefined {
  const list = TxListSchema.parse(parseMirrorJson(text)).transactions;
  return list.find((r) => r.nonce === 0n && !r.scheduled);
}

/** Σ staking_reward_transfers paid to `account` in one record. */
export function rewardPaidTo(record: TxRecord, account: string): bigint {
  return record.staking_reward_transfers
    .filter((t) => t.account === account)
    .reduce((s, t) => s + t.amount, 0n);
}

/**
 * Node rates published in a /network/nodes read: reward_rate_start is the rate for the period that ended
 * at staking_period.from (a read during period q gives rates for q − 1). Verified on testnet: account
 * 0.0.11716689 (node 0) was paid 4,122 = 9 HBAR × 458 in period 20793, and node 0 published 458 then.
 */
export function publishedRates(
  nodes: readonly NetworkNode[],
): { nodeId: number; period: Period; rate: RatePerHbar }[] {
  return nodes.flatMap((n) =>
    n.staking_period
      ? [
          {
            nodeId: n.node_id,
            period: periodOf(mirrorTimestampSeconds(n.staking_period.from)) - 1,
            rate: n.reward_rate_start,
          },
        ]
      : [],
  );
}

/** Mirror form of an SDK transaction ID: "0.0.1001@1796600000.000000123" → "0.0.1001-1796600000-000000123". */
export function mirrorTxId(sdkId: string): string {
  const m = /^(\d+\.\d+\.\d+)@(\d+)\.(\d+)$/.exec(sdkId);
  if (!m?.[1] || !m[2] || !m[3]) throw new Error(`not an SDK transaction ID: ${sdkId}`);
  return `${m[1]}-${m[2]}-${m[3].padStart(9, "0")}`;
}

export class TestnetMirror {
  readonly mirror: Mirror;

  constructor(mirror: Mirror) {
    this.mirror = mirror;
  }

  async stake(): Promise<{ stake: NetworkStake; read: MirrorRead }> {
    const res = await this.mirror.get(STAKE_PATH);
    return { stake: NetworkStakeSchema.parse(parseMirrorJson(res.text)), read: read(res) };
  }

  async nodes(): Promise<{ nodes: NetworkNode[]; reads: MirrorRead[] }> {
    const pages = await this.mirror.getAllPages(NODES_FIRST_PATH);
    const nodes = pages.flatMap((p) => NetworkNodesPageSchema.parse(parseMirrorJson(p.text)).nodes);
    if (new Set(nodes.map((n) => n.node_id)).size !== nodes.length)
      throw new Error("mirror node list repeats a node_id");
    return { nodes, reads: pages.map(read) };
  }

  async account(id: string): Promise<{ account: Account; read: MirrorRead }> {
    const res = await this.mirror.get(accountPath(id));
    const account = AccountSchema.parse(parseMirrorJson(res.text));
    if (account.account !== id) throw new Error(`asked for ${id}, mirror answered ${account.account}`);
    return { account, read: read(res) };
  }

  /** The parent record of a transaction, or null while the mirror does not have it (404). */
  async transaction(txId: string): Promise<{ record: TxRecord; read: MirrorRead } | null> {
    if (!/^\d+\.\d+\.\d+-\d+-\d{9}$/.test(txId)) throw new Error(`not a mirror transaction ID: ${txId}`);
    let res: MirrorResponse;
    try {
      res = await this.mirror.get(`/api/v1/transactions/${txId}`);
    } catch (err) {
      if (isNotFound(err)) return null;
      throw err;
    }
    const record = parentRecord(res.text);
    if (!record) throw new Error(`mirror has ${txId} but no parent record (nonce 0)`);
    return { record, read: read(res) };
  }

  async exchangeRate(): Promise<{ rate: ExchangeRate; read: MirrorRead }> {
    const res = await this.mirror.get("/api/v1/network/exchangerate");
    return { rate: ExchangeRateSchema.parse(parseMirrorJson(res.text)), read: read(res) };
  }
}

/** The public testnet mirror only: these scripts must never read mainnet state by mistake. */
export function testnetMirror(opts: MirrorOptions = {}): TestnetMirror {
  return new TestnetMirror(new Mirror([PUBLIC_TESTNET_MIRROR], opts));
}
