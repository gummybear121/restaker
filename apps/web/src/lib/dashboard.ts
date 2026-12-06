/**
 * The signed-in holder dashboard (build plan Phase 3 task D), browser side: sign-in calls, the
 * GET /v1/me/dashboard call, and a strict parser for its JSON. Amounts arrive as decimal strings and are
 * turned back into bigint tinybar here; nothing is ever a float. The session token is passed in by the
 * caller, which keeps it in memory only (React state), never in localStorage or a cookie.
 *
 * Browsers reach the API through the Next.js /api rewrite (next.config.ts).
 */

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
  cap: bigint | null;
  nextFee: { assessmentId: string; fee: bigint; pdTo: number } | null;
}

/** Only the parts of a holder alert the page shows; `facts` stay as sent (numbers as strings). */
export interface DashboardAlert {
  id: string;
  kind: string;
  severity: "critical" | "warning" | "watch" | "info";
  period: number;
  title: string;
}

export interface Dashboard {
  accountId: string;
  asOf: string;
  period: number;
  tier: ClientTier | null;
  status: ClientStatus | null;
  proposal: DashboardProposal | null;
  executions: DashboardExecution[];
  fees: { assessed: bigint; collected: bigint; unpaid: bigint; assessments: DashboardFeeAssessment[] };
  /** Absent: the API has no allowance data. null: none on record for this account. */
  allowance?: DashboardAllowance | null;
  /** Absent: the API stores no alerts. */
  alerts?: DashboardAlert[];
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

const TIERS = ["free", "paid"] as const;
const STATUSES = ["onboarding", "active", "paused", "offboarded"] as const;
const STATES = ["open", "signed", "executed", "expired", "rejected", "failed"] as const;
const PATHS = ["direct", "schedule", "manual"] as const;
const METHODS = ["allowance", "invoice"] as const;
const SEVERITIES = ["critical", "warning", "watch", "info"] as const;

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
    nextFee: nullable(o, "nextFee", () => {
      const p = `${path}.nextFee`;
      const n = obj(o["nextFee"], p);
      return { assessmentId: str(n, "assessmentId", p), fee: big(n, "fee", p), pdTo: int(n, "pdTo", p) };
    }),
  };
}

function alert(v: unknown, path: string): DashboardAlert {
  const o = obj(v, path);
  return {
    id: str(o, "id", path),
    kind: str(o, "kind", path),
    severity: oneOf(o, "severity", path, SEVERITIES),
    period: int(o, "period", path),
    title: str(o, "title", path),
  };
}

/** The GET /v1/me/dashboard body, checked field by field. Throws DashboardParseError. */
export function parseDashboard(json: unknown): Dashboard {
  const o = obj(json, "dashboard");
  const fees = obj(o["fees"], "fees");
  const d: Dashboard = {
    accountId: str(o, "accountId", "dashboard"),
    asOf: str(o, "asOf", "dashboard"),
    period: int(o, "period", "dashboard"),
    tier: nullable(o, "tier", () => oneOf(o, "tier", "dashboard", TIERS)),
    status: nullable(o, "status", () => oneOf(o, "status", "dashboard", STATUSES)),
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
  };
  if ("allowance" in o) d.allowance = nullable(o, "allowance", () => allowance(o["allowance"], "allowance"));
  if ("alerts" in o) d.alerts = arr(o["alerts"], "alerts").map((a, i) => alert(a, `alerts[${i}]`));
  return d;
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
      res.status === 401 && path === "/v1/me/dashboard"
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
