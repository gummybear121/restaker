import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { HolderAlert, Period, ProposalState, RatePerHbar, Tinybar } from "@restaker/core";
import { periodOf, signingOpen, toWire } from "@restaker/core";
import type { SessionVerifyResult } from "../auth/session.ts";
import { verifySessionToken } from "../auth/session.ts";

/**
 * GET /v1/me/dashboard (build plan Phase 3 task D): the signed-in holder's own state, and
 * POST /v1/me/alerts/:id/ack to acknowledge one of their alerts. The account comes from the session
 * token only (Authorization: Bearer, issued by POST /v1/auth/verify); there is no account parameter, so
 * a holder can never ask for, or acknowledge, another account's records. Every record the store returns
 * is checked against the session's account once more before it is sent.
 *
 * Amounts are tinybar bigints here and decimal strings on the wire (toWire).
 */

export type ClientTier = "free" | "paid";
export type ClientStatus = "onboarding" | "active" | "paused" | "offboarded";
export type ExecutionPath = "direct" | "schedule" | "manual";
export type FeeMethod = "allowance" | "invoice";

/** The account's latest consent. The IP country is never read into the dashboard. */
export interface DashboardConsent {
  termsVersion: string;
  residencyDeclared: string;
  ts: Date;
}

/** The clients row with its latest consent. */
export interface DashboardClient {
  accountId: string;
  tier: ClientTier;
  status: ClientStatus;
  /** Last HBAR allowance to the agent seen approved on chain; 0 after a revocation, null if never seen. */
  allowanceCap: Tinybar | null;
  /** What was left of it when the allowance watcher last read it; null if it never did. */
  allowanceRemaining: Tinybar | null;
  allowanceSeenAt: Date | null;
  consent: DashboardConsent | null;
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

/** The latest unpaid assessment: the fee the next allowance pull is for. */
export interface DashboardNextFee {
  accountId: string;
  assessmentId: string;
  fee: Tinybar;
  pdTo: Period;
}

/** A stored holder alert: the store's row id, its acknowledgement, and core's alert as recorded. */
export interface DashboardAlertRecord {
  accountId: string;
  /** holder_alerts row id; the :id of POST /v1/me/alerts/:id/ack. */
  id: bigint;
  acknowledgedAt: Date | null;
  alert: HolderAlert;
}

export type AcknowledgeResult = "acknowledged" | "already" | "not-found";

/** What the dashboard reads and writes. Every method is asked for one account and must touch only its rows. */
export interface DashboardStore {
  /** The clients row in any status, with its latest consent; undefined when there is none. */
  client(accountId: string): Promise<DashboardClient | undefined>;
  /** The account's open or signed proposal, if any (the newest if there are several). */
  currentProposal(accountId: string): Promise<DashboardProposal | undefined>;
  /** Executed or attempted moves of proposals of periods sincePd on, newest first, at most `limit`. */
  recentExecutions(accountId: string, q: { sincePd: Period; limit: number }): Promise<DashboardExecution[]>;
  /** Assessments ending at or after sincePd, newest first. */
  feeAssessments(accountId: string, q: { sincePd: Period }): Promise<DashboardFeeAssessment[]>;
  /** The latest unpaid assessment with a positive fee, if any. */
  nextFee(accountId: string): Promise<DashboardNextFee | undefined>;
  /** Holder alerts of periods sincePd on, newest period first (most severe first within one), at most `limit`. */
  alerts(accountId: string, q: { sincePd: Period; limit: number }): Promise<DashboardAlertRecord[]>;
  /** Marks the account's alert `id` acknowledged at `at`; "not-found" when it is not this account's. */
  acknowledgeAlert(accountId: string, id: bigint, at: Date): Promise<AcknowledgeResult>;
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
export const ALERT_LIMIT = 50;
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

export interface DashboardAllowance {
  /** Last HBAR allowance to the agent seen approved on chain; 0 after a revocation, null if never seen. */
  cap: Tinybar | null;
  /** What was left of it when last read; null if never read. */
  remaining: Tinybar | null;
  /** When `remaining` was read (ISO time); null if never. */
  seenAt: string | null;
  nextFee: Omit<DashboardNextFee, "accountId"> | null;
}

export interface DashboardResponse {
  accountId: string;
  asOf: string;
  period: Period;
  /** null: the account is not a Restaker client (no clients row). */
  tier: ClientTier | null;
  status: ClientStatus | null;
  /** The latest consent on file; null when none (or no clients row). */
  consent: { termsVersion: string; residencyDeclared: string; ts: string } | null;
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
  /** null: no clients row. */
  allowance: DashboardAllowance | null;
  /** The last 90 periods' alerts, newest period first, at most 50. */
  alerts: { id: bigint; acknowledgedAt: string | null; alert: HolderAlert }[];
}

const BEARER = /^Bearer ([A-Za-z0-9._-]{1,512})$/i;
/** A holder_alerts id: a positive int8. */
const ALERT_ID = /^[1-9]\d{0,18}$/;
const INT8_MAX = 9_223_372_036_854_775_807n;

function bearerToken(req: FastifyRequest): string | undefined {
  const header = req.headers.authorization;
  if (typeof header !== "string") return undefined;
  return BEARER.exec(header.trim())?.[1];
}

/** The session's account, or undefined after answering 401. */
function sessionAccount(
  req: FastifyRequest,
  reply: FastifyReply,
  opts: DashboardRouteOptions,
  at: Date,
): string | undefined {
  const token = bearerToken(req);
  if (token === undefined) {
    void reply.header("www-authenticate", 'Bearer realm="restaker"');
    void reply.code(401).send({
      error: "unauthorized",
      message: "sign in first: send the session token as Authorization: Bearer <token>",
    });
    return undefined;
  }
  const session = opts.verifySession(token, at);
  if (!session.ok) {
    void reply.header("www-authenticate", 'Bearer realm="restaker", error="invalid_token"');
    void reply.code(401).send({ error: session.reason, message: "the session token is not valid" });
    return undefined;
  }
  return session.claims.accountId;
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

/** The :id of the ack route as a row id, or undefined when it cannot name a row. */
export function parseAlertId(raw: string): bigint | undefined {
  if (!ALERT_ID.test(raw)) return undefined;
  const id = BigInt(raw);
  return id <= INT8_MAX ? id : undefined;
}

export function registerDashboardRoutes(app: FastifyInstance, opts: DashboardRouteOptions): void {
  app.get("/v1/me/dashboard", async (req, reply) => {
    void reply.header("cache-control", "no-store");
    const at = opts.now();
    const accountId = sessionAccount(req, reply, opts, at);
    if (accountId === undefined) return reply;
    const period = periodOf(at.getTime() / 1000);
    const { store } = opts;

    let loaded;
    try {
      loaded = await Promise.all([
        store.client(accountId),
        store.currentProposal(accountId),
        store.recentExecutions(accountId, { sincePd: period - HISTORY_DAYS, limit: EXECUTION_LIMIT }),
        store.feeAssessments(accountId, { sincePd: period - FEE_HISTORY_DAYS }),
        store.nextFee(accountId),
        store.alerts(accountId, { sincePd: period - HISTORY_DAYS, limit: ALERT_LIMIT }),
      ]);
    } catch (err) {
      req.log.error({ err }, "dashboard state unavailable");
      return reply.code(503).send({ error: "state_unavailable" });
    }
    const [client, proposal, executions, assessments, nextFee, alerts] = loaded;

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
    const ownNextFee = nextFee && own(nextFee) ? nextFee : undefined;
    const ownAlerts = alerts.filter((r) => own(r) && own(r.alert)).slice(0, ALERT_LIMIT);
    if (foreign > 0) req.log.error({ foreign }, "dashboard store returned rows of another account");

    const body: DashboardResponse = {
      accountId,
      asOf: at.toISOString(),
      period,
      tier: ownClient?.tier ?? null,
      status: ownClient?.status ?? null,
      consent: ownClient?.consent
        ? {
            termsVersion: ownClient.consent.termsVersion,
            residencyDeclared: ownClient.consent.residencyDeclared,
            ts: ownClient.consent.ts.toISOString(),
          }
        : null,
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
      allowance: ownClient
        ? {
            cap: ownClient.allowanceCap,
            remaining: ownClient.allowanceRemaining,
            seenAt: ownClient.allowanceSeenAt?.toISOString() ?? null,
            nextFee: ownNextFee ? withoutAccount(ownNextFee) : null,
          }
        : null,
      alerts: ownAlerts.map((r) => ({
        id: r.id,
        acknowledgedAt: r.acknowledgedAt?.toISOString() ?? null,
        alert: r.alert,
      })),
    };
    return toWire(body);
  });

  app.post<{ Params: { id: string } }>("/v1/me/alerts/:id/ack", async (req, reply) => {
    void reply.header("cache-control", "no-store");
    const at = opts.now();
    const accountId = sessionAccount(req, reply, opts, at);
    if (accountId === undefined) return reply;
    const id = parseAlertId(req.params.id);
    const notFound = () => reply.code(404).send({ error: "not_found", message: "no such alert" });
    if (id === undefined) return notFound();
    let status: AcknowledgeResult;
    try {
      status = await opts.store.acknowledgeAlert(accountId, id, at);
    } catch (err) {
      req.log.error({ err }, "alert acknowledgement unavailable");
      return reply.code(503).send({ error: "state_unavailable" });
    }
    if (status === "not-found") return notFound();
    return { status };
  });
}
