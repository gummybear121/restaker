import type { FastifyInstance, FastifyRequest } from "fastify";
import type { HolderAlert, Period, ProposalState, RatePerHbar, Tinybar } from "@restaker/core";
import { periodOf, signingOpen, toWire } from "@restaker/core";
import type { SessionVerifyResult } from "../auth/session.ts";
import { verifySessionToken } from "../auth/session.ts";

/**
 * GET /v1/me/dashboard (build plan Phase 3 task D): the signed-in holder's own state. The account comes
 * from the session token only (Authorization: Bearer, issued by POST /v1/auth/verify); there is no
 * account parameter, so a holder can never ask for another account. Every record the store returns is
 * checked against the session's account once more before it is sent.
 *
 * Amounts are tinybar bigints here and decimal strings on the wire (toWire).
 */

export type ClientTier = "free" | "paid";
export type ClientStatus = "onboarding" | "active" | "paused" | "offboarded";
export type ExecutionPath = "direct" | "schedule" | "manual";
export type FeeMethod = "allowance" | "invoice";

/** The clients row. */
export interface DashboardClient {
  accountId: string;
  tier: ClientTier;
  /** null when the store cannot tell (see db-store.ts). */
  status: ClientStatus | null;
}

/** A proposals row. */
export interface DashboardProposal {
  accountId: string;
  id: string;
  pd: Period;
  fromNode: number | null;
  toNode: number;
  stake: Tinybar;
  rFrom: RatePerHbar;
  rTo: RatePerHbar;
  gainDay: Tinybar;
  forfeit: Tinybar;
  algo: string;
  snapshotSha: string;
  state: ProposalState;
  expiresAt: Date;
}

/** A proposal joined with its executions row. */
export interface DashboardExecution {
  accountId: string;
  proposalId: string;
  /** The proposal's period. */
  pd: Period;
  fromNode: number | null;
  toNode: number;
  stake: Tinybar;
  state: ProposalState;
  txId: string;
  /** Mirror result code, e.g. SUCCESS. */
  result: string;
  /** Period of the move's consensus; null for a failed attempt. */
  confirmedPd: Period | null;
  path: ExecutionPath;
}

export interface DashboardFeeCollection {
  txId: string;
  amount: Tinybar;
  method: FeeMethod;
  /** PENDING, SUCCESS, or a mirror failure code. */
  result: string;
}

/** A fee_assessments row with its fee_collections row, if any. */
export interface DashboardFeeAssessment {
  accountId: string;
  id: string;
  pdFrom: Period;
  pdTo: Period;
  extra: Tinybar;
  forfeitNet: Tinybar;
  fee: Tinybar;
  collection: DashboardFeeCollection | null;
}

/** clients.allowance_cap and the fee the next pull is for. */
export interface DashboardAllowance {
  accountId: string;
  /** Last HBAR allowance to the agent seen on chain; 0 after a revocation, null if none was ever seen. */
  cap: Tinybar | null;
  nextFee: { assessmentId: string; fee: Tinybar; pdTo: Period } | null;
}

/**
 * What the dashboard reads. Every method is asked for one account and must return only that account's
 * rows. `allowance` and `recentAlerts` are optional: a store without them leaves those fields out.
 */
export interface DashboardStore {
  client(accountId: string): Promise<DashboardClient | undefined>;
  /** The account's open or signed proposal, if any (the newest if there are several). */
  currentProposal(accountId: string): Promise<DashboardProposal | undefined>;
  /** Executed or attempted moves of proposals of periods fromPd..toPd, newest first, at most `limit`. */
  recentExecutions(
    accountId: string,
    q: { fromPd: Period; toPd: Period; limit: number },
  ): Promise<DashboardExecution[]>;
  /** Assessments overlapping periods fromPd..toPd, newest first. */
  feeAssessments(accountId: string, q: { fromPd: Period; toPd: Period }): Promise<DashboardFeeAssessment[]>;
  allowance?(accountId: string): Promise<DashboardAllowance | undefined>;
  /** Holder alerts (packages/core holder-alerts.ts) of periods fromPd on, newest first. */
  recentAlerts?(accountId: string, q: { fromPd: Period; limit: number }): Promise<HolderAlert[]>;
}

export type VerifySession = (token: string, now: Date) => SessionVerifyResult;

export interface DashboardRouteOptions {
  store: DashboardStore;
  /** Checks a session token; see {@link sessionVerifier}. */
  verifySession: VerifySession;
  now: () => Date;
}

/** Days of executions and alerts shown. */
export const HISTORY_DAYS = 90;
/** Days of fee assessments shown: the 12-month fee term. */
export const FEE_HISTORY_DAYS = 365;
export const EXECUTION_LIMIT = 20;
export const ALERT_LIMIT = 20;
/** fee_collections.result of a collection that landed (packages/db FEE_PULL_SUCCESS). */
export const FEE_COLLECTED = "SUCCESS";

/** The verifier for tokens from POST /v1/auth/verify, keyed by API_SESSION_SECRET. */
export function sessionVerifier(secret: Uint8Array): VerifySession {
  return (token, now) => verifySessionToken(token, { secret, now });
}

/** Proposal states a move can still be built for (POST /v1/proposals/:id/tx). */
const OPEN_STATES: ReadonlySet<ProposalState> = new Set(["open", "signed"]);

export interface DashboardFees {
  /** Σ fee over the listed assessments. */
  assessed: Tinybar;
  /** Σ amount of their successful collections. */
  collected: Tinybar;
  /** Σ fee of the positive assessments with no successful collection. */
  unpaid: Tinybar;
  assessments: DashboardFeeAssessment[];
}

export interface DashboardResponse {
  accountId: string;
  asOf: string;
  period: Period;
  /** null: the account is not a Restaker client (no clients row). */
  tier: ClientTier | null;
  status: ClientStatus | null;
  proposal:
    | (Omit<DashboardProposal, "accountId" | "expiresAt"> & {
        expiresAt: string;
        /** True when POST {txPath} can build the move now: open or signed, not expired, before 23:45 UTC. */
        signable: boolean;
        txPath: string;
      })
    | null;
  executions: Omit<DashboardExecution, "accountId">[];
  fees: Omit<DashboardFees, "assessments"> & { assessments: Omit<DashboardFeeAssessment, "accountId">[] };
  allowance?: Omit<DashboardAllowance, "accountId"> | null;
  alerts?: HolderAlert[];
}

const BEARER = /^Bearer ([A-Za-z0-9._-]{1,512})$/i;

function bearerToken(req: FastifyRequest): string | undefined {
  const header = req.headers.authorization;
  if (typeof header !== "string") return undefined;
  return BEARER.exec(header.trim())?.[1];
}

function withoutAccount<T extends { accountId: string }>({ accountId: _, ...rest }: T): Omit<T, "accountId"> {
  return rest;
}

/** Totals over the listed assessments. */
export function feeTotals(
  assessments: readonly DashboardFeeAssessment[],
): Omit<DashboardFees, "assessments"> {
  let assessed = 0n;
  let collected = 0n;
  let unpaid = 0n;
  for (const a of assessments) {
    assessed += a.fee;
    const landed = a.collection !== null && a.collection.result === FEE_COLLECTED;
    if (landed && a.collection) collected += a.collection.amount;
    if (!landed && a.fee > 0n) unpaid += a.fee;
  }
  return { assessed, collected, unpaid };
}

export function registerDashboardRoutes(app: FastifyInstance, opts: DashboardRouteOptions): void {
  app.get("/v1/me/dashboard", async (req, reply) => {
    void reply.header("cache-control", "no-store");
    const at = opts.now();
    const token = bearerToken(req);
    if (token === undefined) {
      void reply.header("www-authenticate", 'Bearer realm="restaker"');
      return reply.code(401).send({
        error: "unauthorized",
        message: "sign in first: send the session token as Authorization: Bearer <token>",
      });
    }
    const session = opts.verifySession(token, at);
    if (!session.ok) {
      void reply.header("www-authenticate", 'Bearer realm="restaker", error="invalid_token"');
      return reply.code(401).send({ error: session.reason, message: "the session token is not valid" });
    }
    const accountId = session.claims.accountId;
    const period = periodOf(at.getTime() / 1000);
    const { store } = opts;

    let loaded;
    try {
      loaded = await Promise.all([
        store.client(accountId),
        store.currentProposal(accountId),
        store.recentExecutions(accountId, {
          fromPd: period - HISTORY_DAYS,
          toPd: period,
          limit: EXECUTION_LIMIT,
        }),
        store.feeAssessments(accountId, { fromPd: period - FEE_HISTORY_DAYS, toPd: period }),
        store.allowance ? store.allowance(accountId) : Promise.resolve(null),
        store.recentAlerts
          ? store.recentAlerts(accountId, { fromPd: period - HISTORY_DAYS, limit: ALERT_LIMIT })
          : Promise.resolve(null),
      ]);
    } catch (err) {
      req.log.error({ err }, "dashboard state unavailable");
      return reply.code(503).send({ error: "state_unavailable" });
    }
    const [client, proposal, executions, assessments, allowance, alerts] = loaded;

    // The store is asked for one account; anything else it returns is a bug and is never sent.
    let foreign = 0;
    const own = <T extends { accountId: string }>(row: T): boolean => {
      if (row.accountId === accountId) return true;
      foreign += 1;
      return false;
    };
    const ownClient = client && own(client) ? client : undefined;
    const ownProposal = proposal && own(proposal) && OPEN_STATES.has(proposal.state) ? proposal : undefined;
    const ownExecutions = executions.filter(own).slice(0, EXECUTION_LIMIT);
    const ownAssessments = assessments.filter(own);
    const ownAllowance = allowance && own(allowance) ? allowance : null;
    const ownAlerts = alerts === null ? null : alerts.filter(own).slice(0, ALERT_LIMIT);
    if (foreign > 0) req.log.error({ foreign }, "dashboard store returned rows of another account");

    const body: DashboardResponse = {
      accountId,
      asOf: at.toISOString(),
      period,
      tier: ownClient?.tier ?? null,
      status: ownClient?.status ?? null,
      proposal: ownProposal
        ? {
            ...withoutAccount(ownProposal),
            expiresAt: ownProposal.expiresAt.toISOString(),
            signable: ownProposal.expiresAt.getTime() > at.getTime() && signingOpen(at),
            txPath: `/v1/proposals/${encodeURIComponent(ownProposal.id)}/tx`,
          }
        : null,
      executions: ownExecutions.map(withoutAccount),
      fees: { ...feeTotals(ownAssessments), assessments: ownAssessments.map(withoutAccount) },
      ...(store.allowance ? { allowance: ownAllowance ? withoutAccount(ownAllowance) : null } : {}),
      ...(ownAlerts === null ? {} : { alerts: ownAlerts }),
    };
    return toWire(body);
  });
}
