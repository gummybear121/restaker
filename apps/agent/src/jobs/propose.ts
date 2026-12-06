import { randomBytes } from "node:crypto";
import type { AllocationClient, Snapshot, StakeMove, TierGeoGate } from "@restaker/core";
import {
  allocateWfV1,
  DEFAULT_RECOMMENDATION_GATE,
  exclusionsFromHistory,
  formatHbar,
  nodeEventExclusions,
  nodeEventsFromArchive,
  periodOf,
  periodStartSeconds,
  recommendationGate,
  SIGNING_CLOSES_SECOND_OF_DAY,
  signingOpen,
  TERMS_VERSION,
  WF_V1_LIMITS,
} from "@restaker/core";
import type {
  Control,
  ControlKey,
  Db,
  NewProposalRow,
  ProposalCandidateRow,
  ProposalRow,
  WriteProposalsResult,
} from "@restaker/db";
import {
  getControl,
  KillSwitchError,
  leavingNodes,
  proposalCandidates,
  proposalsOpenOrFor,
  writeProposals,
} from "@restaker/db";
import type { Mirror } from "@restaker/hedera";
import { fetchAccount } from "@restaker/hedera";
import type { FileArchive } from "../archive/file-archive.ts";
import { StaleSnapshotError } from "./crawl-accounts.ts";
import { loadArchivedSnapshot } from "./report.ts";

/**
 * Daily `allocate` job (build plan Section 4.2 step [5], Section 4.5; Phase 2 tasks B and J): runs
 * wf-v1 on today's archived snapshot for every client with a current consent and writes the proposals.
 *
 * - Refuses after 23:45 UTC (signing closes; Section 3.3 Timing) and while the operator's `proposals`
 *   kill switch is off.
 * - Needs today's archived snapshot (never an older one).
 * - Idempotent per (client, period): a client that already has a proposal for today is left alone and
 *   its move counts as committed, so a re-run never re-spends the same room. A client never has more
 *   than one open proposal: an open one from an earlier period blocks a new one until it expires.
 */

/** What the job needs from the database. dbProposalStore is the Postgres one; tests use memory. */
export interface ProposalStore {
  control(key: ControlKey): Promise<Control>;
  /** Onboarding or active clients, each with their latest consent. */
  candidates(): Promise<ProposalCandidateRow[]>;
  /** Every open proposal (any period) and every proposal of `pd` (any state). */
  proposalsOpenOrFor(pd: number): Promise<ProposalRow[]>;
  /** Nodes with a human-confirmed "leaving" flag. */
  leavingNodes(): Promise<number[]>;
  writeProposals(rows: readonly NewProposalRow[], now: Date): Promise<WriteProposalsResult>;
}

export function dbProposalStore(db: Db, actor = "agent:propose"): ProposalStore {
  return {
    control: (key) => getControl(db, key),
    candidates: () => proposalCandidates(db),
    proposalsOpenOrFor: (pd) => proposalsOpenOrFor(db, pd),
    leavingNodes: () => leavingNodes(db),
    writeProposals: (rows, now) => writeProposals(db, rows, { now, actor }),
  };
}

/** A client's account as the mirror shows it now. */
export interface ClientAccount {
  accountId: string;
  balance: bigint;
  stakedNodeId: number | null;
  declineReward: boolean;
  deleted: boolean;
}
export type AccountSource = (accountId: string) => Promise<ClientAccount>;

export function mirrorAccountSource(mirror: Mirror): AccountSource {
  return async (id) => {
    const { account: a } = await fetchAccount(mirror, id);
    return {
      accountId: a.account,
      balance: a.balance.balance,
      stakedNodeId: a.staked_node_id,
      declineReward: a.decline_reward,
      deleted: a.deleted,
    };
  };
}

/** One archived day, as the target filters need it. */
export interface HistoryDay {
  snapshot: Pick<Snapshot, "period" | "nodes">;
  nodePages: readonly string[];
}
/** Archived days with from ≤ period ≤ to, any order; missing days are simply absent. */
export type HistorySource = (from: number, to: number) => HistoryDay[];

export function archiveHistory(archive: FileArchive): HistorySource {
  return (from, to) =>
    archive
      .periods()
      .filter((p) => p >= from && p <= to)
      .map((p) => {
        const files = archive
          .manifest(p)
          .files.filter((f) => f.role === "snapshot" && /^network-nodes-\d+\.json$/.test(f.file))
          .map((f) => f.file)
          .sort((a, b) => Number(/\d+/.exec(a)?.[0]) - Number(/\d+/.exec(b)?.[0]));
        return {
          snapshot: loadArchivedSnapshot(archive, p),
          nodePages: files.map((f) => archive.readFile(p, f)),
        };
      });
}

export interface ProposeDeps {
  archive: FileArchive;
  store: ProposalStore;
  accounts: AccountSource;
  /** Defaults to the archive itself. */
  history?: HistorySource;
}

export interface ProposeOptions {
  now?: Date;
  /** A consent counts only under these terms. Defaults to core's TERMS_VERSION. */
  termsVersion?: string;
  recommendationGate?: TierGeoGate;
}

export type JobSkipReason =
  | "terms-outdated"
  | "recommendation-gated"
  | "already-proposed"
  | "open-proposal"
  | "account-deleted"
  | "account-unavailable";

export interface ProposeSummary {
  period: number;
  snapshotHash: string;
  algo: string;
  /** False while the archive holds fewer than 14 days before today: unknown nodes are excluded. */
  historyComplete: boolean;
  excludedNodes: { nodeId: number; reason: string }[];
  /** Clients with a consent on file that the job looked at. */
  clients: number;
  skipped: { accountId: string; reason: string }[];
  proposals: {
    id: string;
    accountId: string;
    fromNode: number;
    toNode: number;
    stakeHbar: string;
    gainDayTinybar: string;
    forfeitTinybar: string;
  }[];
  inserted: string[];
  existing: string[];
  expired: string[];
}

export class SigningWindowClosedError extends Error {
  override name = "SigningWindowClosedError";
}

/**
 * A new proposal ID: 16 random bytes, base64url (22 characters). Opaque on purpose: it is published
 * (the holder's move memo `restaker:move:<id>`, `move_executed.dec` and its id), so it must never be
 * derived from the account. Idempotency per (client, period) does not rest on it: the job skips a
 * client that already has a proposal for the period, and the proposals_pd_account_uq index refuses a
 * second row whatever its ID.
 */
export function newProposalId(): string {
  return randomBytes(16).toString("base64url");
}

async function assertProposalsOn(store: ProposalStore): Promise<void> {
  const c = await store.control("proposals");
  if (!c.enabled) throw new KillSwitchError(c);
}

/** Proposals in these states hold room on their target for the period. */
const COMMITTED_STATES: ReadonlySet<ProposalRow["state"]> = new Set(["open", "signed", "executed"]);

export async function runProposals(deps: ProposeDeps, opts: ProposeOptions = {}): Promise<ProposeSummary> {
  const now = opts.now ?? new Date();
  if (!signingOpen(now)) {
    throw new SigningWindowClosedError(
      `signing closed at 23:45 UTC; no proposals for period ${periodOf(now.getTime() / 1000)}`,
    );
  }
  await assertProposalsOn(deps.store);

  const period = periodOf(now.getTime() / 1000);
  if (!deps.archive.has(period)) {
    throw new StaleSnapshotError(`period ${period} is not archived yet; run the snapshot first`);
  }
  const snapshot = loadArchivedSnapshot(deps.archive, period);
  if (snapshot.period !== period) {
    throw new StaleSnapshotError(`archived pd-${period} holds the snapshot of period ${snapshot.period}`);
  }
  const snapshotHash = deps.archive.manifest(period).sha256;

  // Target filters (Section 3.3 step 2): history (new, swing), node events, operator "leaving" flags.
  const limits = WF_V1_LIMITS;
  const days = (deps.history ?? archiveHistory(deps.archive))(period - limits.historyPeriods, period);
  const history = exclusionsFromHistory(
    [...days.map((d) => d.snapshot).filter((s) => s.period !== period), snapshot],
    limits,
  );
  const exclusions = new Map(history.exclusions);
  const events = nodeEventsFromArchive(
    days.map((d) => ({ period: d.snapshot.period, nodePages: d.nodePages })),
  );
  for (const [id, why] of nodeEventExclusions(events, period, limits.historyPeriods)) {
    if (!exclusions.has(id)) exclusions.set(id, why);
  }
  for (const id of await deps.store.leavingNodes()) {
    if (!exclusions.has(id)) exclusions.set(id, "leaving (operator-confirmed)");
  }

  const termsVersion = opts.termsVersion ?? TERMS_VERSION;
  const gate = opts.recommendationGate ?? DEFAULT_RECOMMENDATION_GATE;
  const skipped: ProposeSummary["skipped"] = [];
  const skip = (accountId: string, reason: JobSkipReason) => skipped.push({ accountId, reason });

  const existing = await deps.store.proposalsOpenOrFor(period);
  const today = new Map(existing.filter((p) => p.pd === period).map((p) => [p.accountId, p]));
  const openEarlier = new Set(
    existing
      .filter((p) => p.pd !== period && p.state === "open" && p.expiresAt.getTime() > now.getTime())
      .map((p) => p.accountId),
  );
  const committed: StakeMove[] = [...today.values()]
    .filter((p) => COMMITTED_STATES.has(p.state))
    .map((p) => ({ from: p.fromNode ?? -1, to: p.toNode, stake: p.stake }));

  const candidates = [...(await deps.store.candidates())].sort((a, b) =>
    a.accountId < b.accountId ? -1 : a.accountId > b.accountId ? 1 : 0,
  );
  const clients: AllocationClient[] = [];
  for (const c of candidates) {
    if (c.termsVersion !== termsVersion) {
      skip(c.accountId, "terms-outdated");
      continue;
    }
    // Section 3.8 / Phase 4: a declared or detected excluded jurisdiction gets no personalised proposal.
    const countries = [c.residencyDeclared, ...(c.ipCountry ? [c.ipCountry] : [])];
    if (countries.some((country) => !recommendationGate(country, gate).allowed)) {
      skip(c.accountId, "recommendation-gated");
      continue;
    }
    if (today.has(c.accountId)) {
      skip(c.accountId, "already-proposed");
      continue;
    }
    if (openEarlier.has(c.accountId)) {
      skip(c.accountId, "open-proposal");
      continue;
    }
    let account: ClientAccount;
    try {
      account = await deps.accounts(c.accountId);
    } catch {
      skip(c.accountId, "account-unavailable");
      continue;
    }
    if (account.deleted) {
      skip(c.accountId, "account-deleted");
      continue;
    }
    clients.push({
      clientId: c.accountId,
      accountId: c.accountId,
      stakedNodeId: account.stakedNodeId,
      stake: account.balance,
      declineReward: account.declineReward,
      ...(c.lastMovePeriod !== null ? { lastMovePeriod: c.lastMovePeriod } : {}),
    });
  }

  const result = allocateWfV1({ snapshot, snapshotHash, clients, exclusions, committed, limits });
  for (const s of result.skipped) skipped.push({ accountId: s.clientId, reason: s.reason });

  const expiresAt = new Date((periodStartSeconds(period) + SIGNING_CLOSES_SECOND_OF_DAY) * 1000);
  const proposed = result.proposals.map((p) => ({ id: newProposalId(), p }));
  const rows: NewProposalRow[] = proposed.map(({ id, p }) => ({
    id,
    pd: period,
    accountId: p.accountId,
    fromNode: p.fromNode,
    toNode: p.toNode,
    stake: p.stake,
    rFrom: p.rateOld,
    rTo: p.rateNew,
    gainDay: p.projectedDailyGain,
    forfeit: p.forfeit,
    algo: p.algoVersion,
    snapshotSha: p.snapshotHash,
    expiresAt,
  }));

  // The operator may have pulled the switch while the allocator ran.
  if (rows.length > 0) await assertProposalsOn(deps.store);
  const written = await deps.store.writeProposals(rows, now);

  return {
    period,
    snapshotHash,
    algo: result.algoVersion,
    historyComplete: history.complete,
    excludedNodes: [...exclusions].sort(([a], [b]) => a - b).map(([nodeId, reason]) => ({ nodeId, reason })),
    clients: candidates.length,
    skipped,
    proposals: proposed.map(({ id, p }) => ({
      id,
      accountId: p.accountId,
      fromNode: p.fromNode,
      toNode: p.toNode,
      stakeHbar: formatHbar(p.stake),
      gainDayTinybar: p.projectedDailyGain.toString(),
      forfeitTinybar: p.forfeit.toString(),
    })),
    inserted: written.inserted,
    existing: written.existing,
    expired: written.expired,
  };
}
