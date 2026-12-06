/**
 * The signed-in holder dashboard (build plan Phase 3 task D), browser side: sign-in calls, the
 * GET /v1/me/dashboard call, and a strict parser for its JSON. Amounts arrive as decimal strings and are
 * turned back into bigint tinybar here; nothing is ever a float. The session token is passed in by the
 * caller, which keeps it in memory only (React state), never in localStorage or a cookie.
 *
 * Browsers reach the API through the Next.js /api rewrite (next.config.ts).
 */

import type { HolderAlert, HolderAlertSeverity, NodeEvent } from "@restaker/core";
import {
  STALE_ALERT_DAYS,
  TINYBARS_PER_HBAR,
  displayApr,
  displayBps,
  displayWholeHbar,
  formatHbar,
  periodDate,
} from "@restaker/core";

export const API_BASE = "/api";

export type ClientTier = "free" | "paid";
export type ClientStatus = "onboarding" | "active" | "paused" | "offboarded";
export type ProposalState = "open" | "signed" | "executed" | "expired" | "rejected" | "failed";
export type ExecutionPath = "direct" | "schedule" | "manual";
export type FeeMethod = "allowance" | "invoice";

export interface DashboardProposal {
  id: string;
  pd: number;
  fromNode: number | null;
  toNode: number;
  stake: bigint;
  rFrom: bigint;
  rTo: bigint;
  gainDay: bigint;
  forfeit: bigint;
  algo: string;
  snapshotSha: string;
  state: ProposalState;
  expiresAt: string;
  signable: boolean;
  /** API path that builds the move's unsigned bytes: POST it. */
  txPath: string;
}

export interface DashboardExecution {
  proposalId: string;
  pd: number;
  fromNode: number | null;
  toNode: number;
  stake: bigint;
  state: ProposalState;
  txId: string;
  result: string;
  confirmedPd: number | null;
  path: ExecutionPath;
}

export interface DashboardFeeAssessment {
  id: string;
  pdFrom: number;
  pdTo: number;
  extra: bigint;
  forfeitNet: bigint;
  fee: bigint;
  collection: { txId: string; amount: bigint; method: FeeMethod; result: string } | null;
}

export interface DashboardAllowance {
  /** Last allowance to Restaker seen approved on chain; 0 after a revocation, null if never seen. */
  cap: bigint | null;
  /** What was left of it when last read; null if never read. */
  remaining: bigint | null;
  /** When `remaining` was read (ISO time); null if never. */
  seenAt: string | null;
  nextFee: { assessmentId: string; fee: bigint; pdTo: number } | null;
}

export interface DashboardConsent {
  termsVersion: string;
  residencyDeclared: string;
  ts: string;
}

/** A stored holder alert: `id` is the store row id (what POST /v1/me/alerts/:id/ack takes). */
export interface DashboardAlert {
  id: string;
  acknowledgedAt: string | null;
  /** The engine's alert, every amount back to bigint. */
  alert: HolderAlert;
}

export interface Dashboard {
  accountId: string;
  asOf: string;
  period: number;
  tier: ClientTier | null;
  status: ClientStatus | null;
  /** The latest consent on file; null when none. */
  consent: DashboardConsent | null;
  proposal: DashboardProposal | null;
  executions: DashboardExecution[];
  fees: { assessed: bigint; collected: bigint; unpaid: bigint; assessments: DashboardFeeAssessment[] };
  /** null: not a Restaker client. */
  allowance: DashboardAllowance | null;
  /** The last 90 days' alerts, newest day first, at most 50. */
  alerts: DashboardAlert[];
}

export class DashboardParseError extends Error {
  readonly path: string;
  constructor(path: string, message: string) {
    super(`${path}: ${message}`);
    this.path = path;
  }
}

// ── A small strict reader (the web has no zod) ─────────────────────────────

type Obj = Record<string, unknown>;
const WIRE_INT = /^-?(?:0|[1-9]\d*)$/;

function obj(v: unknown, path: string): Obj {
  if (typeof v !== "object" || v === null || Array.isArray(v))
    throw new DashboardParseError(path, "not an object");
  return v as Obj;
}
function arr(v: unknown, path: string): unknown[] {
  if (!Array.isArray(v)) throw new DashboardParseError(path, "not an array");
  return v;
}
function str(o: Obj, k: string, path: string): string {
  const v = o[k];
  if (typeof v !== "string") throw new DashboardParseError(`${path}.${k}`, "not a string");
  return v;
}
function bool(o: Obj, k: string, path: string): boolean {
  const v = o[k];
  if (typeof v !== "boolean") throw new DashboardParseError(`${path}.${k}`, "not a boolean");
  return v;
}
function int(o: Obj, k: string, path: string): number {
  const v = o[k];
  if (typeof v !== "number" || !Number.isSafeInteger(v))
    throw new DashboardParseError(`${path}.${k}`, "not an integer");
  return v;
}
function intOrNull(o: Obj, k: string, path: string): number | null {
  return o[k] === null ? null : int(o, k, path);
}
/** A bigint sent as a canonical decimal string (toWire). */
function big(o: Obj, k: string, path: string): bigint {
  const v = o[k];
  if (typeof v !== "string" || !WIRE_INT.test(v))
    throw new DashboardParseError(`${path}.${k}`, "not a decimal integer string");
  return BigInt(v);
}
function oneOf<T extends string>(o: Obj, k: string, path: string, values: readonly T[]): T {
  const v = str(o, k, path);
  if (!(values as readonly string[]).includes(v))
    throw new DashboardParseError(`${path}.${k}`, `not one of ${values.join(", ")}`);
  return v as T;
}
function nullable<T>(o: Obj, k: string, read: () => T): T | null {
  return o[k] === null ? null : read();
}
/** A key toWire leaves out when its value was undefined. */
function optional<T>(o: Obj, k: string, read: () => T): T | undefined {
  return o[k] === undefined ? undefined : read();
}
function strings(o: Obj, k: string, path: string): string[] {
  return arr(o[k], `${path}.${k}`).map((v, i) => {
    if (typeof v !== "string") throw new DashboardParseError(`${path}.${k}[${i}]`, "not a string");
    return v;
  });
}

const TIERS = ["free", "paid"] as const;
const STATUSES = ["onboarding", "active", "paused", "offboarded"] as const;
const STATES = ["open", "signed", "executed", "expired", "rejected", "failed"] as const;
const PATHS = ["direct", "schedule", "manual"] as const;
const METHODS = ["allowance", "invoice"] as const;
const SEVERITIES = ["critical", "warning", "watch", "info"] as const;
const ALERT_KINDS = [
  "node-removed",
  "node-over-cap",
  "node-near-cap",
  "node-changed",
  "stale",
  "recovered",
] as const;
const NODE_EVENT_KINDS = ["created", "deleted", "updated"] as const;

function proposal(v: unknown, path: string): DashboardProposal {
  const o = obj(v, path);
  return {
    id: str(o, "id", path),
    pd: int(o, "pd", path),
    fromNode: intOrNull(o, "fromNode", path),
    toNode: int(o, "toNode", path),
    stake: big(o, "stake", path),
    rFrom: big(o, "rFrom", path),
    rTo: big(o, "rTo", path),
    gainDay: big(o, "gainDay", path),
    forfeit: big(o, "forfeit", path),
    algo: str(o, "algo", path),
    snapshotSha: str(o, "snapshotSha", path),
    state: oneOf(o, "state", path, STATES),
    expiresAt: str(o, "expiresAt", path),
    signable: bool(o, "signable", path),
    txPath: str(o, "txPath", path),
  };
}

function execution(v: unknown, path: string): DashboardExecution {
  const o = obj(v, path);
  return {
    proposalId: str(o, "proposalId", path),
    pd: int(o, "pd", path),
    fromNode: intOrNull(o, "fromNode", path),
    toNode: int(o, "toNode", path),
    stake: big(o, "stake", path),
    state: oneOf(o, "state", path, STATES),
    txId: str(o, "txId", path),
    result: str(o, "result", path),
    confirmedPd: intOrNull(o, "confirmedPd", path),
    path: oneOf(o, "path", path, PATHS),
  };
}

function assessment(v: unknown, path: string): DashboardFeeAssessment {
  const o = obj(v, path);
  return {
    id: str(o, "id", path),
    pdFrom: int(o, "pdFrom", path),
    pdTo: int(o, "pdTo", path),
    extra: big(o, "extra", path),
    forfeitNet: big(o, "forfeitNet", path),
    fee: big(o, "fee", path),
    collection: nullable(o, "collection", () => {
      const p = `${path}.collection`;
      const c = obj(o["collection"], p);
      return {
        txId: str(c, "txId", p),
        amount: big(c, "amount", p),
        method: oneOf(c, "method", p, METHODS),
        result: str(c, "result", p),
      };
    }),
  };
}

function allowance(v: unknown, path: string): DashboardAllowance {
  const o = obj(v, path);
  return {
    cap: nullable(o, "cap", () => big(o, "cap", path)),
    remaining: nullable(o, "remaining", () => big(o, "remaining", path)),
    seenAt: nullable(o, "seenAt", () => str(o, "seenAt", path)),
    nextFee: nullable(o, "nextFee", () => {
      const p = `${path}.nextFee`;
      const n = obj(o["nextFee"], p);
      return { assessmentId: str(n, "assessmentId", p), fee: big(n, "fee", p), pdTo: int(n, "pdTo", p) };
    }),
  };
}

function consent(v: unknown, path: string): DashboardConsent {
  const o = obj(v, path);
  return {
    termsVersion: str(o, "termsVersion", path),
    residencyDeclared: str(o, "residencyDeclared", path),
    ts: str(o, "ts", path),
  };
}

function nodeEvent(v: unknown, path: string): NodeEvent {
  const o = obj(v, path);
  return {
    nodeId: int(o, "nodeId", path),
    period: int(o, "period", path),
    kind: oneOf(o, "kind", path, NODE_EVENT_KINDS),
    fields: strings(o, "fields", path),
  };
}

/** A core HolderAlert as toWire sends it: bigints as decimal strings, undefined facts left out. */
export function parseHolderAlert(v: unknown, path: string): HolderAlert {
  const o = obj(v, path);
  const base = {
    id: str(o, "id", path),
    severity: oneOf(o, "severity", path, SEVERITIES),
    accountId: str(o, "accountId", path),
    period: int(o, "period", path),
    title: str(o, "title", path),
  };
  const p = `${path}.facts`;
  const f = obj(o["facts"], p);
  const kind = oneOf(o, "kind", path, ALERT_KINDS);
  switch (kind) {
    case "node-removed":
      return {
        ...base,
        kind,
        facts: {
          nodeId: int(f, "nodeId", p),
          nodeAccountId: optional(f, "nodeAccountId", () => str(f, "nodeAccountId", p)),
          lastSeenPeriod: optional(f, "lastSeenPeriod", () => int(f, "lastSeenPeriod", p)),
          stakeHbar: big(f, "stakeHbar", p),
          networkRate: big(f, "networkRate", p),
          dailyLoss: big(f, "dailyLoss", p),
          pendingRewardForfeited: big(f, "pendingRewardForfeited", p),
        },
      };
    case "node-over-cap":
      return {
        ...base,
        kind,
        facts: {
          nodeId: int(f, "nodeId", p),
          nodeAccountId: str(f, "nodeAccountId", p),
          stakeRewarded: big(f, "stakeRewarded", p),
          maxStake: big(f, "maxStake", p),
          rate: big(f, "rate", p),
          previousRate: optional(f, "previousRate", () => big(f, "previousRate", p)),
          networkRate: big(f, "networkRate", p),
          stakeHbar: big(f, "stakeHbar", p),
          dailyLoss: big(f, "dailyLoss", p),
        },
      };
    case "node-near-cap":
      return {
        ...base,
        kind,
        facts: {
          nodeId: int(f, "nodeId", p),
          nodeAccountId: str(f, "nodeAccountId", p),
          stakeRewarded: big(f, "stakeRewarded", p),
          maxStake: big(f, "maxStake", p),
          fillBps: big(f, "fillBps", p),
          headroom: big(f, "headroom", p),
          bufferBps: big(f, "bufferBps", p),
        },
      };
    case "node-changed":
      return {
        ...base,
        kind,
        facts: {
          nodeId: int(f, "nodeId", p),
          events: arr(f["events"], `${p}.events`).map((e, i) => nodeEvent(e, `${p}.events[${i}]`)),
        },
      };
    case "stale": {
      const threshold = int(f, "threshold", p);
      const known = STALE_ALERT_DAYS.find((d) => d === threshold);
      if (known === undefined)
        throw new DashboardParseError(`${p}.threshold`, `not one of ${STALE_ALERT_DAYS.join(", ")}`);
      return {
        ...base,
        kind,
        facts: {
          nodeId: int(f, "nodeId", p),
          threshold: known,
          unpaidDays: int(f, "unpaidDays", p),
          stakePeriodStart: int(f, "stakePeriodStart", p),
          forfeitStartsPeriod: int(f, "forfeitStartsPeriod", p),
          daysUntilForfeit: int(f, "daysUntilForfeit", p),
          pendingReward: big(f, "pendingReward", p),
        },
      };
    }
    case "recovered":
      return {
        ...base,
        kind,
        facts: {
          nodeId: int(f, "nodeId", p),
          nodeAccountId: str(f, "nodeAccountId", p),
          stakeRewarded: big(f, "stakeRewarded", p),
          maxStake: big(f, "maxStake", p),
          rate: big(f, "rate", p),
          networkRate: big(f, "networkRate", p),
          nearCap: bool(f, "nearCap", p),
        },
      };
  }
}

function alertRecord(v: unknown, path: string): DashboardAlert {
  const o = obj(v, path);
  return {
    id: str(o, "id", path),
    acknowledgedAt: nullable(o, "acknowledgedAt", () => str(o, "acknowledgedAt", path)),
    alert: parseHolderAlert(o["alert"], `${path}.alert`),
  };
}

/** The GET /v1/me/dashboard body, checked field by field. Throws DashboardParseError. */
export function parseDashboard(json: unknown): Dashboard {
  const o = obj(json, "dashboard");
  const fees = obj(o["fees"], "fees");
  return {
    accountId: str(o, "accountId", "dashboard"),
    asOf: str(o, "asOf", "dashboard"),
    period: int(o, "period", "dashboard"),
    tier: nullable(o, "tier", () => oneOf(o, "tier", "dashboard", TIERS)),
    status: nullable(o, "status", () => oneOf(o, "status", "dashboard", STATUSES)),
    consent: nullable(o, "consent", () => consent(o["consent"], "consent")),
    proposal: nullable(o, "proposal", () => proposal(o["proposal"], "proposal")),
    executions: arr(o["executions"], "executions").map((e, i) => execution(e, `executions[${i}]`)),
    fees: {
      assessed: big(fees, "assessed", "fees"),
      collected: big(fees, "collected", "fees"),
      unpaid: big(fees, "unpaid", "fees"),
      assessments: arr(fees["assessments"], "fees.assessments").map((a, i) =>
        assessment(a, `fees.assessments[${i}]`),
      ),
    },
    allowance: nullable(o, "allowance", () => allowance(o["allowance"], "allowance")),
    alerts: arr(o["alerts"], "alerts").map((a, i) => alertRecord(a, `alerts[${i}]`)),
  };
}

// ── Alerts for display ─────────────────────────────────────────────────────

const SEVERITY_RANK: Record<HolderAlertSeverity, number> = { critical: 0, warning: 1, watch: 2, info: 3 };

/** Newest day first; within a day, most severe first (ties keep the API's order). */
export function sortAlerts(alerts: readonly DashboardAlert[]): DashboardAlert[] {
  return [...alerts].sort(
    (x, y) =>
      y.alert.period - x.alert.period || SEVERITY_RANK[x.alert.severity] - SEVERITY_RANK[y.alert.severity],
  );
}

/** Critical and warning alerts are highlighted. */
export function isUrgent(severity: HolderAlertSeverity): boolean {
  return severity === "critical" || severity === "warning";
}

export interface AlertFact {
  label: string;
  value: string;
}

const tinybarText = (t: bigint) => `${formatHbar(t)} HBAR`;
const wholeTinybarText = (t: bigint) => `${displayWholeHbar(t)} HBAR`;
const wholeHbarText = (h: bigint) => wholeTinybarText(h * TINYBARS_PER_HBAR);
const aprText = (rate: bigint) => `${displayApr(rate)} a year`;
const nodeText = (id: number, account: string | undefined) =>
  account === undefined ? `node ${id}` : `node ${id} (${account})`;

/** The facts that matter for each kind of alert, formatted from the exact bigint values. */
export function alertFacts(a: HolderAlert): AlertFact[] {
  switch (a.kind) {
    case "node-removed": {
      const f = a.facts;
      return [
        { label: "Node", value: nodeText(f.nodeId, f.nodeAccountId) },
        ...(f.lastSeenPeriod === undefined
          ? []
          : [{ label: "Last seen", value: periodDate(f.lastSeenPeriod) }]),
        { label: "Your stake", value: wholeHbarText(f.stakeHbar) },
        { label: "Reward lost per day", value: tinybarText(f.dailyLoss) },
        { label: "Pending reward forfeited", value: tinybarText(f.pendingRewardForfeited) },
      ];
    }
    case "node-over-cap": {
      const f = a.facts;
      return [
        { label: "Node", value: nodeText(f.nodeId, f.nodeAccountId) },
        { label: "Node rate", value: `${aprText(f.rate)} (network ${displayApr(f.networkRate)})` },
        ...(f.previousRate === undefined ? [] : [{ label: "Rate before", value: aprText(f.previousRate) }]),
        {
          label: "Stake on the node",
          value: `${wholeTinybarText(f.stakeRewarded)} of a ${wholeTinybarText(f.maxStake)} cap`,
        },
        { label: "Reward lost per day", value: tinybarText(f.dailyLoss) },
      ];
    }
    case "node-near-cap": {
      const f = a.facts;
      return [
        { label: "Node", value: nodeText(f.nodeId, f.nodeAccountId) },
        { label: "Filled", value: `${displayBps(f.fillBps)} of its cap` },
        { label: "Room left", value: wholeTinybarText(f.headroom) },
      ];
    }
    case "node-changed": {
      const f = a.facts;
      return [
        { label: "Node", value: nodeText(f.nodeId, undefined) },
        ...f.events.map((e) => ({
          label: periodDate(e.period),
          value: e.fields.length > 0 ? `${e.kind}: ${e.fields.join(", ")}` : e.kind,
        })),
      ];
    }
    case "stale": {
      const f = a.facts;
      return [
        { label: "Node", value: nodeText(f.nodeId, undefined) },
        { label: "Days without a reward payout", value: String(f.unpaidDays) },
        {
          label: "Reward starts to be forfeited",
          value: `${periodDate(f.forfeitStartsPeriod)} (in ${f.daysUntilForfeit} days)`,
        },
        { label: "Pending reward", value: tinybarText(f.pendingReward) },
      ];
    }
    case "recovered": {
      const f = a.facts;
      return [
        { label: "Node", value: nodeText(f.nodeId, f.nodeAccountId) },
        { label: "Node rate", value: `${aprText(f.rate)} (network ${displayApr(f.networkRate)})` },
        { label: "Room under the cap", value: f.nearCap ? "still nearly full" : "yes" },
      ];
    }
  }
}

// ── Sign-in (POST /v1/auth/challenge, POST /v1/auth/verify) ────────────────

export interface Challenge {
  challengeId: string;
  accountId: string;
  /** The exact text the wallet signs with hedera_signMessage. */
  message: string;
  expiresAt: string;
}

export interface Session {
  token: string;
  accountId: string;
  expiresAt: string;
}

export function parseChallenge(json: unknown): Challenge {
  const o = obj(json, "challenge");
  return {
    challengeId: str(o, "challengeId", "challenge"),
    accountId: str(o, "accountId", "challenge"),
    message: str(o, "message", "challenge"),
    expiresAt: str(o, "expiresAt", "challenge"),
  };
}

export function parseSession(json: unknown): Session {
  const o = obj(json, "session");
  return {
    token: str(o, "token", "session"),
    accountId: str(o, "accountId", "session"),
    expiresAt: str(o, "expiresAt", "session"),
  };
}

/** A wallet's hedera_signMessage: the base64 SignatureMap over the challenge text. */
export type SignMessage = (accountId: string, message: string) => Promise<string>;

export type Result<T> = { ok: true; data: T } | { ok: false; status: number; message: string };
export type Fetch = (input: string, init?: RequestInit) => Promise<Response>;

async function call<T>(
  fetchFn: Fetch,
  path: string,
  init: RequestInit,
  parse: (json: unknown) => T,
): Promise<Result<T>> {
  let res: Response;
  try {
    res = await fetchFn(`${API_BASE}${path}`, { ...init, cache: "no-store" });
  } catch {
    return { ok: false, status: 0, message: "The Restaker API is not reachable right now." };
  }
  const json: unknown = await res.json().catch(() => null);
  if (!res.ok) {
    const body = typeof json === "object" && json !== null ? (json as Obj) : {};
    const detail = typeof body["message"] === "string" ? body["message"] : body["error"];
    const message =
      res.status === 401 && path.startsWith("/v1/me/")
        ? "Your session has ended. Sign in again."
        : res.status === 503
          ? "The dashboard data is not available right now. Try again in a minute."
          : typeof detail === "string"
            ? detail
            : `HTTP ${res.status}`;
    return { ok: false, status: res.status, message };
  }
  try {
    return { ok: true, data: parse(json) };
  } catch (e) {
    return { ok: false, status: res.status, message: `Unexpected answer from the API (${String(e)}).` };
  }
}

const postJson = (body: unknown): RequestInit => ({
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify(body),
});

export function requestChallenge(accountId: string, fetchFn: Fetch = fetch): Promise<Result<Challenge>> {
  return call(fetchFn, "/v1/auth/challenge", postJson({ accountId }), parseChallenge);
}

export function verifyChallenge(
  input: { challengeId: string; signature: string; message: string },
  fetchFn: Fetch = fetch,
): Promise<Result<Session>> {
  return call(fetchFn, "/v1/auth/verify", postJson(input), parseSession);
}

export function fetchDashboard(token: string, fetchFn: Fetch = fetch): Promise<Result<Dashboard>> {
  return call(
    fetchFn,
    "/v1/me/dashboard",
    { method: "GET", headers: { authorization: `Bearer ${token}` } },
    parseDashboard,
  );
}

export interface AckResult {
  status: "acknowledged" | "already";
}

export function parseAck(json: unknown): AckResult {
  const o = obj(json, "ack");
  return { status: oneOf(o, "status", "ack", ["acknowledged", "already"] as const) };
}

/** Acknowledges one of the session account's alerts by its row id (DashboardAlert.id). */
export function acknowledgeAlert(
  token: string,
  id: string,
  fetchFn: Fetch = fetch,
): Promise<Result<AckResult>> {
  return call(
    fetchFn,
    `/v1/me/alerts/${encodeURIComponent(id)}/ack`,
    { method: "POST", headers: { authorization: `Bearer ${token}` } },
    parseAck,
  );
}

/**
 * The wallet signs the challenge text exactly as issued, then the API checks it and issues a session
 * for the challenge's account (and only that account).
 */
export async function completeSignIn(
  challenge: Challenge,
  sign: SignMessage,
  fetchFn: Fetch = fetch,
): Promise<Result<Session>> {
  let signature: string;
  try {
    signature = await sign(challenge.accountId, challenge.message);
  } catch (e) {
    return { ok: false, status: 0, message: `The wallet did not sign: ${String(e)}` };
  }
  const s = await verifyChallenge(
    { challengeId: challenge.challengeId, signature, message: challenge.message },
    fetchFn,
  );
  if (s.ok && s.data.accountId !== challenge.accountId)
    return { ok: false, status: 0, message: `Signed in as ${s.data.accountId}, not ${challenge.accountId}.` };
  return s;
}
