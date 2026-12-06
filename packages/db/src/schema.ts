import { sql } from "drizzle-orm";
import {
  bigint,
  bigserial,
  boolean,
  check,
  index,
  integer,
  jsonb,
  numeric,
  pgEnum,
  pgTable,
  primaryKey,
  smallint,
  text,
  timestamp,
  uniqueIndex,
} from "drizzle-orm/pg-core";

/**
 * Postgres schema, build plan Section 4.4. Every amount is tinybar in NUMERIC(30,0) read as bigint;
 * there is no float column anywhere (schema.test.ts enforces it). `pd` is the staking period, the
 * UTC epoch day. Mirror timestamps are kept as the mirror's "seconds.nanos" text, never as floats.
 */

/** Tinybar amount: NUMERIC(30,0) mapped to bigint. */
const tinybar = (name: string) => numeric(name, { precision: 30, scale: 0, mode: "bigint" });
/** Per-HBAR daily rate in tinybar (fits easily in int8). */
const rate = (name: string) => bigint(name, { mode: "bigint" });
const pd = (name = "pd") => integer(name);
const ts = (name: string) => timestamp(name, { withTimezone: true, mode: "date" });
const sha256 = (name: string) => text(name);

export const nodeEventKind = pgEnum("node_event_kind", [
  "create",
  "update",
  "delete",
  "absent",
  "announcement",
]);
export const clientTier = pgEnum("client_tier", ["free", "paid"]);
export const walletKind = pgEnum("wallet_kind", ["hashpack", "kabila", "dropp", "ledger", "manual", "other"]);
export const clientStatus = pgEnum("client_status", ["onboarding", "active", "paused", "offboarded"]);
export const proposalState = pgEnum("proposal_state", [
  "open",
  "signed",
  "executed",
  "expired",
  "rejected",
  "failed",
]);
export const executionPath = pgEnum("execution_path", ["direct", "schedule", "manual"]);
export const scheduleState = pgEnum("schedule_state", [
  "pending",
  "signed",
  "executed",
  "deleted",
  "expired",
]);
export const payoutReason = pgEnum("payout_reason", ["pre_assessment", "stale_365"]);
export const feeMethod = pgEnum("fee_method", ["allowance", "invoice"]);
export const costKind = pgEnum("cost_kind", [
  "hcs",
  "hedera_fee",
  "x402_inference",
  "mirror_api",
  "infra_offchain",
  "registry",
]);
export const currency = pgEnum("currency", ["tinybar", "usd_micros"]);
export const outboxState = pgEnum("outbox_state", ["pending", "submitted", "confirmed", "failed"]);
export const segment = pgEnum("segment", [
  "removed",
  "over-cap",
  "stale",
  "watch",
  "declined",
  "not-node-staked",
  "fine",
]);

// ── Data pipeline and archive ──────────────────────────────────────────────

export const periods = pgTable("periods", {
  pd: pd().primaryKey(),
  fromTs: text("from_ts").notNull(),
  detectedAt: ts("detected_at").notNull(),
  nodestakeupdateTx: text("nodestakeupdate_tx"),
});

export const nodeSnapshots = pgTable(
  "node_snapshots",
  {
    pd: pd()
      .notNull()
      .references(() => periods.pd),
    page: smallint("page").notNull(),
    raw: jsonb("raw").notNull(),
    sha256: sha256("sha256").notNull(),
    source: text("source").notNull(),
  },
  (t) => [primaryKey({ columns: [t.pd, t.page] })],
);

export const networkSnapshots = pgTable("network_snapshots", {
  pd: pd()
    .primaryKey()
    .references(() => periods.pd),
  raw: jsonb("raw").notNull(),
  sha256: sha256("sha256").notNull(),
  /** max_staking_reward_rate_per_hbar: R of period pd − 1. */
  R: rate("r").notNull(),
  maxTotalReward: tinybar("max_total_reward").notNull(),
  unreserved: tinybar("unreserved").notNull(),
  /** Balance ratio b as an exact decimal string (8 significant digits, rounded down). */
  b: text("b").notNull(),
  /** Content digest over the period's snapshot files (anchored on HCS). */
  digest: sha256("digest").notNull(),
});

/** V9: staking.* and other properties read from file 0.0.121, one row per read. */
export const networkConfig = pgTable("network_config", {
  id: bigserial("id", { mode: "bigint" }).primaryKey(),
  readAt: ts("read_at").notNull(),
  source: text("source").notNull(),
  properties: jsonb("properties").notNull(),
  sha256: sha256("sha256").notNull(),
});

export const nodes = pgTable("nodes", {
  nodeId: integer("node_id").primaryKey(),
  nodeAccountId: text("node_account_id").notNull(),
  description: text("description"),
  firstSeenPd: pd("first_seen_pd").notNull(),
  lastSeenPd: pd("last_seen_pd").notNull(),
  removedPd: pd("removed_pd"),
  flags: text("flags")
    .array()
    .notNull()
    .default(sql`'{}'::text[]`),
});

/**
 * Node lifecycle events (Phase 2 task I), written by the node-events job (ops-store.ts recordNodeEvents).
 * `event_key` makes the writes idempotent: `archive:<pd>:<node>:<signal>` for a snapshot diff,
 * `mirror:<consensus_timestamp>` for a NODECREATE/NODEUPDATE/NODEDELETE transaction.
 */
export const nodeEvents = pgTable(
  "node_events",
  {
    id: bigserial("id", { mode: "bigint" }).primaryKey(),
    nodeId: integer("node_id").notNull(),
    kind: nodeEventKind("kind").notNull(),
    sourceUrl: text("source_url"),
    confirmedBy: text("confirmed_by"),
    confirmedAt: ts("confirmed_at"),
    /** Snapshot diff: the period the change is first visible in. Mirror: the transaction's period. */
    pd: pd(),
    /** "archive" (snapshot diff), "mirror" (transaction feed) or "operator". */
    source: text("source").notNull().default("archive"),
    /** Node fields that changed (snapshot field names, or the transaction body's field names). */
    fields: text("fields")
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    detail: jsonb("detail"),
    eventKey: text("event_key"),
    observedAt: ts("observed_at").notNull().defaultNow(),
  },
  (t) => [index("node_events_node_idx").on(t.nodeId), uniqueIndex("node_events_event_key_uq").on(t.eventKey)],
);

/**
 * Suggested node flags (Phase 2 task J1): the node-events job (or announcement triage) suggests, an
 * operator confirms or rejects. A suggestion is never a flag: only confirmLeaving writes 'leaving' into
 * nodes.flags, which is what the allocator reads. One suggestion per event (event_id unique).
 */
export const nodeFlagSuggestions = pgTable(
  "node_flag_suggestions",
  {
    id: bigserial("id", { mode: "bigint" }).primaryKey(),
    nodeId: integer("node_id").notNull(),
    flag: text("flag").notNull().default("leaving"),
    eventId: bigint("event_id", { mode: "bigint" }).references(() => nodeEvents.id),
    reason: text("reason").notNull(),
    source: text("source").notNull(),
    suggestedAt: ts("suggested_at").notNull(),
    state: text("state").notNull().default("open"),
    reviewedBy: text("reviewed_by"),
    reviewedAt: ts("reviewed_at"),
    reviewReason: text("review_reason"),
  },
  (t) => [
    uniqueIndex("node_flag_suggestions_event_uq").on(t.eventId),
    index("node_flag_suggestions_open_idx")
      .on(t.nodeId)
      .where(sql`${t.state} = 'open'`),
    check("node_flag_suggestions_flag", sql`${t.flag} IN ('leaving')`),
    check("node_flag_suggestions_state", sql`${t.state} IN ('open', 'confirmed', 'rejected')`),
    check(
      "node_flag_suggestions_review",
      sql`(${t.state} = 'open') = (${t.reviewedBy} IS NULL AND ${t.reviewedAt} IS NULL)`,
    ),
  ],
);

export const accountScans = pgTable(
  "account_scans",
  {
    scanId: bigint("scan_id", { mode: "bigint" }).notNull(),
    accountId: text("account_id").notNull(),
    balance: tinybar("balance").notNull(),
    stakedNodeId: integer("staked_node_id"),
    declineReward: boolean("decline_reward").notNull(),
    stakePeriodStart: text("stake_period_start"),
    segment: segment("segment").notNull(),
  },
  (t) => [primaryKey({ columns: [t.scanId, t.accountId] }), index("account_scans_segment_idx").on(t.segment)],
);

/**
 * Σ reward lost per year per segment of one stored crawl, tinybar, versus the network rate R of the
 * scan's period (core checkAccount). Written once the whole crawl is stored, or recomputed by
 * `scan-losses` from the stored rows and the archived snapshot.
 */
export const accountScanSegments = pgTable(
  "account_scan_segments",
  {
    scanId: bigint("scan_id", { mode: "bigint" }).notNull(),
    segment: segment("segment").notNull(),
    lossPerYear: tinybar("loss_per_year").notNull(),
  },
  (t) => [primaryKey({ columns: [t.scanId, t.segment] })],
);

// ── Clients and consent ────────────────────────────────────────────────────

export const clients = pgTable("clients", {
  accountId: text("account_id").primaryKey(),
  tier: clientTier("tier").notNull().default("free"),
  walletKind: walletKind("wallet_kind").notNull(),
  allowanceCap: tinybar("allowance_cap"),
  /** Holder chose to appear in the public ledger as a salted hash instead of the account ID. */
  optHashInLedger: boolean("opt_hash_in_ledger").notNull().default(true),
  status: clientStatus("status").notNull().default("onboarding"),
  /**
   * What the agent may still pull under the allowance (the mirror's `amount`), as the hourly allowance
   * watcher last read it: written on every observation, 0 when the mirror lists none. Null when the
   * watcher never read it. allowance_cap is the approved amount; this is what is left of it.
   */
  allowanceRemaining: tinybar("allowance_remaining"),
  /** When the watcher last read the allowance (the run time). */
  allowanceSeenAt: ts("allowance_seen_at"),
});

export const consents = pgTable(
  "consents",
  {
    id: bigserial("id", { mode: "bigint" }).primaryKey(),
    accountId: text("account_id")
      .notNull()
      .references(() => clients.accountId),
    termsVersion: text("terms_version").notNull(),
    disclosureHash: sha256("disclosure_hash").notNull(),
    residencyDeclared: text("residency_declared").notNull(),
    ipCountry: text("ip_country"),
    signedChallenge: text("signed_challenge").notNull(),
    ts: ts("ts").notNull(),
  },
  // The latest consent of one account (holder-reads.ts clientByAccount).
  (t) => [index("consents_account_ts_idx").on(t.accountId, t.ts)],
);

// ── Proposals and execution ────────────────────────────────────────────────

export const proposals = pgTable(
  "proposals",
  {
    id: text("id").primaryKey(),
    pd: pd().notNull(),
    accountId: text("account_id")
      .notNull()
      .references(() => clients.accountId),
    fromNode: integer("from_node"),
    toNode: integer("to_node").notNull(),
    stake: tinybar("stake").notNull(),
    rFrom: rate("r_from").notNull(),
    rTo: rate("r_to").notNull(),
    gainDay: tinybar("gain_day").notNull(),
    forfeit: tinybar("forfeit").notNull(),
    algo: text("algo").notNull(),
    snapshotSha: sha256("snapshot_sha").notNull(),
    state: proposalState("state").notNull().default("open"),
    expiresAt: ts("expires_at").notNull(),
  },
  (t) => [
    uniqueIndex("proposals_pd_account_uq").on(t.pd, t.accountId),
    // Never more than one open proposal per client, whatever the period.
    uniqueIndex("proposals_one_open_per_account_uq")
      .on(t.accountId)
      .where(sql`${t.state} = 'open'`),
    // One account's proposals, newest period first (holder-reads.ts).
    index("proposals_account_pd_idx").on(t.accountId, t.pd),
  ],
);

export const executions = pgTable("executions", {
  proposalId: text("proposal_id")
    .primaryKey()
    .references(() => proposals.id),
  txId: text("tx_id").notNull(),
  result: text("result").notNull(),
  confirmedPd: pd("confirmed_pd"),
  path: executionPath("path").notNull(),
});

export const schedules = pgTable("schedules", {
  scheduleId: text("schedule_id").primaryKey(),
  accountId: text("account_id")
    .notNull()
    .references(() => clients.accountId),
  targetNode: integer("target_node").notNull(),
  expiry: ts("expiry").notNull(),
  state: scheduleState("state").notNull().default("pending"),
});

export const payoutTriggers = pgTable("payout_triggers", {
  id: bigserial("id", { mode: "bigint" }).primaryKey(),
  accountId: text("account_id").notNull(),
  txId: text("tx_id").notNull().unique(),
  reason: payoutReason("reason").notNull(),
  rewardPaid: tinybar("reward_paid"),
});

// ── Fees ───────────────────────────────────────────────────────────────────

export const feeAssessments = pgTable(
  "fee_assessments",
  {
    id: text("id").primaryKey(),
    accountId: text("account_id")
      .notNull()
      .references(() => clients.accountId),
    pdFrom: pd("pd_from").notNull(),
    pdTo: pd("pd_to").notNull(),
    extra: tinybar("extra").notNull(),
    forfeitNet: tinybar("forfeit_net").notNull(),
    fee: tinybar("fee").notNull(),
    basisHashes: text("basis_hashes").array().notNull(),
  },
  (t) => [
    check("fee_assessments_fee_nonneg", sql`${t.fee} >= 0`),
    check("fee_assessments_range", sql`${t.pdFrom} <= ${t.pdTo}`),
    // One account's assessments, newest first (holder-reads.ts).
    index("fee_assessments_account_pd_to_idx").on(t.accountId, t.pdTo),
  ],
);

export const feeCollections = pgTable(
  "fee_collections",
  {
    assessmentId: text("assessment_id")
      .notNull()
      .references(() => feeAssessments.id),
    txId: text("tx_id").notNull(),
    amount: tinybar("amount").notNull(),
    method: feeMethod("method").notNull(),
    result: text("result").notNull(),
  },
  // Idempotent per (holder, month): one collection per assessment.
  (t) => [primaryKey({ columns: [t.assessmentId] })],
);

// ── Agent P&L ──────────────────────────────────────────────────────────────

export const costs = pgTable("costs", {
  id: text("id").primaryKey(),
  kind: costKind("kind").notNull(),
  amount: tinybar("amount").notNull(),
  currency: currency("currency").notNull(),
  txId: text("tx_id"),
  invoiceHash: sha256("invoice_hash"),
  /** Staking period the cost was incurred in (consensus day), for the daily `cost:hcs:<pd>` batch. */
  pd: pd(),
});

export const capital = pgTable("capital", {
  id: text("id").primaryKey(),
  amount: tinybar("amount").notNull(),
  fromAccount: text("from_account").notNull(),
  txId: text("tx_id").notNull().unique(),
  note: text("note").notNull(),
});

export const llmCalls = pgTable("llm_calls", {
  id: text("id").primaryKey(),
  purpose: text("purpose").notNull(),
  model: text("model").notNull(),
  provider: text("provider").notNull(),
  tokensIn: integer("tokens_in").notNull(),
  tokensOut: integer("tokens_out").notNull(),
  /** USD micros (off-chain billing) or tinybar (x402); see costs.currency for the paired row. */
  cost: bigint("cost", { mode: "bigint" }).notNull(),
  x402Tx: text("x402_tx"),
});

export const notifications = pgTable("notifications", {
  id: bigserial("id", { mode: "bigint" }).primaryKey(),
  accountId: text("account_id").notNull(),
  channel: text("channel").notNull(),
  kind: text("kind").notNull(),
  sentAt: ts("sent_at"),
  state: text("state").notNull(),
});

// ── Holder alerts ──────────────────────────────────────────────────────────

/**
 * Per holder, the packages/core HolderAlertState the last holder-alerts run returned (JSON-safe), to
 * pass back as the next run's baseline. `pd` is the state's period; it only moves forward
 * (holder-alerts-store.ts saveHolderAlertState).
 */
export const holderAlertState = pgTable("holder_alert_state", {
  accountId: text("account_id")
    .primaryKey()
    .references(() => clients.accountId),
  pd: pd().notNull(),
  state: jsonb("state").notNull(),
  updatedAt: ts("updated_at").notNull().defaultNow(),
});

/**
 * Holder alerts emitted by the daily run (packages/core holderAlerts), stored, not delivered. One per
 * (account, kind, period): a re-run writes nothing new. `payload` is the whole alert, bigints encoded
 * losslessly (holder-alerts-store.ts).
 */
export const holderAlertRecords = pgTable(
  "holder_alerts",
  {
    id: bigserial("id", { mode: "bigint" }).primaryKey(),
    accountId: text("account_id")
      .notNull()
      .references(() => clients.accountId),
    kind: text("kind").notNull(),
    severity: text("severity").notNull(),
    pd: pd().notNull(),
    payload: jsonb("payload").notNull(),
    createdAt: ts("created_at").notNull().defaultNow(),
    acknowledgedAt: ts("acknowledged_at"),
  },
  (t) => [
    uniqueIndex("holder_alerts_account_kind_pd_uq").on(t.accountId, t.kind, t.pd),
    index("holder_alerts_account_pd_idx").on(t.accountId, t.pd),
  ],
);

// ── HCS ledger and audit ───────────────────────────────────────────────────

export const ledgerOutbox = pgTable("ledger_outbox", {
  /** The message `id`: the outbox is idempotent on it. */
  msgId: text("msg_id").primaryKey(),
  payload: text("payload").notNull(),
  state: outboxState("state").notNull().default("pending"),
  topicSeq: bigint("topic_seq", { mode: "bigint" }),
  runningHash: text("running_hash"),
  submittedTx: text("submitted_tx"),
  /** When the row was queued (the operator console's oldest-pending age). Rows from before migration
   * 0003 carry the migration time. */
  queuedAt: ts("queued_at").defaultNow(),
});

// ── Operator console ───────────────────────────────────────────────────────

/**
 * Global kill switches (Phase 2 task J): one row per switch. No row means enabled. Every change also
 * writes an audit_log row (controls.ts setControl).
 */
export const operatorControls = pgTable(
  "operator_controls",
  {
    key: text("key").primaryKey(),
    enabled: boolean("enabled").notNull(),
    reason: text("reason").notNull(),
    changedAt: ts("changed_at").notNull(),
    changedBy: text("changed_by").notNull(),
  },
  (t) => [check("operator_controls_key", sql`${t.key} IN ('proposals', 'fee_pulls')`)],
);

/** Append-only: packages/db/sql/grants.sql revokes UPDATE, DELETE and TRUNCATE from the app role. */
export const auditLog = pgTable("audit_log", {
  id: bigserial("id", { mode: "bigint" }).primaryKey(),
  at: ts("at").notNull().defaultNow(),
  actor: text("actor").notNull(),
  entity: text("entity").notNull(),
  entityId: text("entity_id").notNull(),
  action: text("action").notNull(),
  before: jsonb("before"),
  after: jsonb("after"),
});
