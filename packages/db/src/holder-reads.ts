import { and, desc, eq, gte, inArray, sql } from "drizzle-orm";
import type {
  clientStatus,
  clientTier,
  executionPath,
  feeMethod,
  proposalState,
  walletKind,
} from "./schema.ts";
import { clients, consents, executions, feeAssessments, feeCollections, proposals } from "./schema.ts";
import type { ProposalRow } from "./controls.ts";
import type { Db } from "./store.ts";

/**
 * Per-account reads for the holder dashboard (GET /v1/me/dashboard). Each is one indexed query on the
 * account (migration 0004 adds the account indexes), whatever the client's tier or status.
 */

export interface HolderConsent {
  id: bigint;
  termsVersion: string;
  disclosureHash: string;
  residencyDeclared: string;
  ipCountry: string | null;
  ts: Date;
}

export interface HolderClient {
  accountId: string;
  tier: (typeof clientTier.enumValues)[number];
  status: (typeof clientStatus.enumValues)[number];
  walletKind: (typeof walletKind.enumValues)[number];
  /** Last HBAR allowance to the agent seen approved on chain; 0 after a revocation, null if never seen. */
  allowanceCap: bigint | null;
  /** What was left of it when the allowance watcher last read it; null if it never did. */
  allowanceRemaining: bigint | null;
  allowanceSeenAt: Date | null;
  optHashInLedger: boolean;
  /** The latest consent by time (whatever its terms version); null when none is on file. */
  consent: HolderConsent | null;
}

/**
 * The client row with its latest consent, in any status (onboarding, active, paused, offboarded) and
 * with or without a consent. Undefined only when there is no clients row.
 */
export async function clientByAccount(db: Db, accountId: string): Promise<HolderClient | undefined> {
  const latest = db
    .select({
      id: consents.id,
      termsVersion: consents.termsVersion,
      disclosureHash: consents.disclosureHash,
      residencyDeclared: consents.residencyDeclared,
      ipCountry: consents.ipCountry,
      ts: consents.ts,
    })
    .from(consents)
    .where(eq(consents.accountId, clients.accountId))
    .orderBy(desc(consents.ts), desc(consents.id))
    .limit(1)
    .as("latest_consent");
  const [row] = await db
    .select({
      accountId: clients.accountId,
      tier: clients.tier,
      status: clients.status,
      walletKind: clients.walletKind,
      allowanceCap: clients.allowanceCap,
      allowanceRemaining: clients.allowanceRemaining,
      allowanceSeenAt: clients.allowanceSeenAt,
      optHashInLedger: clients.optHashInLedger,
      consent: {
        id: latest.id,
        termsVersion: latest.termsVersion,
        disclosureHash: latest.disclosureHash,
        residencyDeclared: latest.residencyDeclared,
        ipCountry: latest.ipCountry,
        ts: latest.ts,
      },
    })
    .from(clients)
    .leftJoinLateral(latest, sql`true`)
    .where(eq(clients.accountId, accountId));
  return row;
}

/** Proposal states a move can still be built for. */
const OPEN_STATES: (typeof proposalState.enumValues)[number][] = ["open", "signed"];

/** The account's open or signed proposal, the newest period's if there are several; undefined if none. */
export async function openProposalFor(db: Db, accountId: string): Promise<ProposalRow | undefined> {
  const [row] = await db
    .select()
    .from(proposals)
    .where(and(eq(proposals.accountId, accountId), inArray(proposals.state, OPEN_STATES)))
    .orderBy(desc(proposals.pd), desc(proposals.id))
    .limit(1);
  return row;
}

/** A proposal joined with its executions row. */
export interface HolderExecution {
  accountId: string;
  proposalId: string;
  /** The proposal's period. */
  pd: number;
  fromNode: number | null;
  toNode: number;
  stake: bigint;
  rFrom: bigint;
  rTo: bigint;
  gainDay: bigint;
  forfeit: bigint;
  state: (typeof proposalState.enumValues)[number];
  txId: string;
  /** Mirror result code, e.g. SUCCESS. */
  result: string;
  /** Period of the move's consensus; null for a failed attempt. */
  confirmedPd: number | null;
  path: (typeof executionPath.enumValues)[number];
}

/**
 * Executed or attempted moves of the account's proposals of periods sincePd on, newest period first,
 * at most `limit` (proposals without an executions row are left out).
 */
export async function executionsFor(
  db: Db,
  accountId: string,
  sincePd: number,
  limit: number,
): Promise<HolderExecution[]> {
  return db
    .select({
      accountId: proposals.accountId,
      proposalId: proposals.id,
      pd: proposals.pd,
      fromNode: proposals.fromNode,
      toNode: proposals.toNode,
      stake: proposals.stake,
      rFrom: proposals.rFrom,
      rTo: proposals.rTo,
      gainDay: proposals.gainDay,
      forfeit: proposals.forfeit,
      state: proposals.state,
      txId: executions.txId,
      result: executions.result,
      confirmedPd: executions.confirmedPd,
      path: executions.path,
    })
    .from(proposals)
    .innerJoin(executions, eq(executions.proposalId, proposals.id))
    .where(and(eq(proposals.accountId, accountId), gte(proposals.pd, sincePd)))
    .orderBy(desc(proposals.pd), desc(proposals.id))
    .limit(limit);
}

export interface HolderFeeCollection {
  txId: string;
  amount: bigint;
  method: (typeof feeMethod.enumValues)[number];
  /** PENDING, SUCCESS, or a mirror failure code. */
  result: string;
}

/** A fee_assessments row with its fee_collections row (at most one per assessment), if any. */
export interface HolderFeeAssessment {
  id: string;
  accountId: string;
  pdFrom: number;
  pdTo: number;
  extra: bigint;
  forfeitNet: bigint;
  fee: bigint;
  basisHashes: string[];
  collection: HolderFeeCollection | null;
}

/**
 * The account's assessments whose period range ends at or after sincePd (so those overlapping
 * sincePd onwards), with their collections, in one query; newest (highest pd_to) first.
 */
export async function feeAssessmentsFor(
  db: Db,
  accountId: string,
  sincePd: number,
): Promise<HolderFeeAssessment[]> {
  const rows = await db
    .select({
      id: feeAssessments.id,
      accountId: feeAssessments.accountId,
      pdFrom: feeAssessments.pdFrom,
      pdTo: feeAssessments.pdTo,
      extra: feeAssessments.extra,
      forfeitNet: feeAssessments.forfeitNet,
      fee: feeAssessments.fee,
      basisHashes: feeAssessments.basisHashes,
      collection: {
        txId: feeCollections.txId,
        amount: feeCollections.amount,
        method: feeCollections.method,
        result: feeCollections.result,
      },
    })
    .from(feeAssessments)
    .leftJoin(feeCollections, eq(feeCollections.assessmentId, feeAssessments.id))
    .where(and(eq(feeAssessments.accountId, accountId), gte(feeAssessments.pdTo, sincePd)))
    .orderBy(desc(feeAssessments.pdTo), desc(feeAssessments.id));
  return rows;
}
