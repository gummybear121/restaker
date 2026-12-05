CREATE TYPE "public"."client_status" AS ENUM('onboarding', 'active', 'paused', 'offboarded');--> statement-breakpoint
CREATE TYPE "public"."client_tier" AS ENUM('free', 'paid');--> statement-breakpoint
CREATE TYPE "public"."cost_kind" AS ENUM('hcs', 'hedera_fee', 'x402_inference', 'mirror_api', 'infra_offchain', 'registry');--> statement-breakpoint
CREATE TYPE "public"."currency" AS ENUM('tinybar', 'usd_micros');--> statement-breakpoint
CREATE TYPE "public"."execution_path" AS ENUM('direct', 'schedule', 'manual');--> statement-breakpoint
CREATE TYPE "public"."fee_method" AS ENUM('allowance', 'invoice');--> statement-breakpoint
CREATE TYPE "public"."node_event_kind" AS ENUM('create', 'update', 'delete', 'absent', 'announcement');--> statement-breakpoint
CREATE TYPE "public"."outbox_state" AS ENUM('pending', 'submitted', 'confirmed', 'failed');--> statement-breakpoint
CREATE TYPE "public"."payout_reason" AS ENUM('pre_assessment', 'stale_365');--> statement-breakpoint
CREATE TYPE "public"."proposal_state" AS ENUM('open', 'signed', 'executed', 'expired', 'rejected', 'failed');--> statement-breakpoint
CREATE TYPE "public"."schedule_state" AS ENUM('pending', 'signed', 'executed', 'deleted', 'expired');--> statement-breakpoint
CREATE TYPE "public"."segment" AS ENUM('removed', 'over-cap', 'stale', 'watch', 'declined', 'not-node-staked', 'fine');--> statement-breakpoint
CREATE TYPE "public"."wallet_kind" AS ENUM('hashpack', 'kabila', 'dropp', 'ledger', 'manual', 'other');--> statement-breakpoint
CREATE TABLE "account_scans" (
	"scan_id" bigint NOT NULL,
	"account_id" text NOT NULL,
	"balance" numeric(30, 0) NOT NULL,
	"staked_node_id" integer,
	"decline_reward" boolean NOT NULL,
	"stake_period_start" text,
	"segment" "segment" NOT NULL,
	CONSTRAINT "account_scans_scan_id_account_id_pk" PRIMARY KEY("scan_id","account_id")
);
--> statement-breakpoint
CREATE TABLE "audit_log" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"at" timestamp with time zone DEFAULT now() NOT NULL,
	"actor" text NOT NULL,
	"entity" text NOT NULL,
	"entity_id" text NOT NULL,
	"action" text NOT NULL,
	"before" jsonb,
	"after" jsonb
);
--> statement-breakpoint
CREATE TABLE "capital" (
	"id" text PRIMARY KEY NOT NULL,
	"amount" numeric(30, 0) NOT NULL,
	"from_account" text NOT NULL,
	"tx_id" text NOT NULL,
	"note" text NOT NULL,
	CONSTRAINT "capital_tx_id_unique" UNIQUE("tx_id")
);
--> statement-breakpoint
CREATE TABLE "clients" (
	"account_id" text PRIMARY KEY NOT NULL,
	"tier" "client_tier" DEFAULT 'free' NOT NULL,
	"wallet_kind" "wallet_kind" NOT NULL,
	"allowance_cap" numeric(30, 0),
	"opt_hash_in_ledger" boolean DEFAULT true NOT NULL,
	"status" "client_status" DEFAULT 'onboarding' NOT NULL
);
--> statement-breakpoint
CREATE TABLE "consents" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"account_id" text NOT NULL,
	"terms_version" text NOT NULL,
	"disclosure_hash" text NOT NULL,
	"residency_declared" text NOT NULL,
	"ip_country" text,
	"signed_challenge" text NOT NULL,
	"ts" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "costs" (
	"id" text PRIMARY KEY NOT NULL,
	"kind" "cost_kind" NOT NULL,
	"amount" numeric(30, 0) NOT NULL,
	"currency" "currency" NOT NULL,
	"tx_id" text,
	"invoice_hash" text
);
--> statement-breakpoint
CREATE TABLE "executions" (
	"proposal_id" text PRIMARY KEY NOT NULL,
	"tx_id" text NOT NULL,
	"result" text NOT NULL,
	"confirmed_pd" integer,
	"path" "execution_path" NOT NULL
);
--> statement-breakpoint
CREATE TABLE "fee_assessments" (
	"id" text PRIMARY KEY NOT NULL,
	"account_id" text NOT NULL,
	"pd_from" integer NOT NULL,
	"pd_to" integer NOT NULL,
	"extra" numeric(30, 0) NOT NULL,
	"forfeit_net" numeric(30, 0) NOT NULL,
	"fee" numeric(30, 0) NOT NULL,
	"basis_hashes" text[] NOT NULL,
	CONSTRAINT "fee_assessments_fee_nonneg" CHECK ("fee_assessments"."fee" >= 0),
	CONSTRAINT "fee_assessments_range" CHECK ("fee_assessments"."pd_from" <= "fee_assessments"."pd_to")
);
--> statement-breakpoint
CREATE TABLE "fee_collections" (
	"assessment_id" text NOT NULL,
	"tx_id" text NOT NULL,
	"amount" numeric(30, 0) NOT NULL,
	"method" "fee_method" NOT NULL,
	"result" text NOT NULL,
	CONSTRAINT "fee_collections_assessment_id_pk" PRIMARY KEY("assessment_id")
);
--> statement-breakpoint
CREATE TABLE "ledger_outbox" (
	"msg_id" text PRIMARY KEY NOT NULL,
	"payload" text NOT NULL,
	"state" "outbox_state" DEFAULT 'pending' NOT NULL,
	"topic_seq" bigint,
	"running_hash" text,
	"submitted_tx" text
);
--> statement-breakpoint
CREATE TABLE "llm_calls" (
	"id" text PRIMARY KEY NOT NULL,
	"purpose" text NOT NULL,
	"model" text NOT NULL,
	"provider" text NOT NULL,
	"tokens_in" integer NOT NULL,
	"tokens_out" integer NOT NULL,
	"cost" bigint NOT NULL,
	"x402_tx" text
);
--> statement-breakpoint
CREATE TABLE "network_config" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"read_at" timestamp with time zone NOT NULL,
	"source" text NOT NULL,
	"properties" jsonb NOT NULL,
	"sha256" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "network_snapshots" (
	"pd" integer PRIMARY KEY NOT NULL,
	"raw" jsonb NOT NULL,
	"sha256" text NOT NULL,
	"r" bigint NOT NULL,
	"max_total_reward" numeric(30, 0) NOT NULL,
	"unreserved" numeric(30, 0) NOT NULL,
	"b" text NOT NULL,
	"digest" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "node_events" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"node_id" integer NOT NULL,
	"kind" "node_event_kind" NOT NULL,
	"source_url" text,
	"confirmed_by" text,
	"confirmed_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "node_snapshots" (
	"pd" integer NOT NULL,
	"page" smallint NOT NULL,
	"raw" jsonb NOT NULL,
	"sha256" text NOT NULL,
	"source" text NOT NULL,
	CONSTRAINT "node_snapshots_pd_page_pk" PRIMARY KEY("pd","page")
);
--> statement-breakpoint
CREATE TABLE "nodes" (
	"node_id" integer PRIMARY KEY NOT NULL,
	"node_account_id" text NOT NULL,
	"description" text,
	"first_seen_pd" integer NOT NULL,
	"last_seen_pd" integer NOT NULL,
	"removed_pd" integer,
	"flags" text[] DEFAULT '{}'::text[] NOT NULL
);
--> statement-breakpoint
CREATE TABLE "notifications" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"account_id" text NOT NULL,
	"channel" text NOT NULL,
	"kind" text NOT NULL,
	"sent_at" timestamp with time zone,
	"state" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "payout_triggers" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"account_id" text NOT NULL,
	"tx_id" text NOT NULL,
	"reason" "payout_reason" NOT NULL,
	"reward_paid" numeric(30, 0),
	CONSTRAINT "payout_triggers_tx_id_unique" UNIQUE("tx_id")
);
--> statement-breakpoint
CREATE TABLE "periods" (
	"pd" integer PRIMARY KEY NOT NULL,
	"from_ts" text NOT NULL,
	"detected_at" timestamp with time zone NOT NULL,
	"nodestakeupdate_tx" text
);
--> statement-breakpoint
CREATE TABLE "proposals" (
	"id" text PRIMARY KEY NOT NULL,
	"pd" integer NOT NULL,
	"account_id" text NOT NULL,
	"from_node" integer,
	"to_node" integer NOT NULL,
	"stake" numeric(30, 0) NOT NULL,
	"r_from" bigint NOT NULL,
	"r_to" bigint NOT NULL,
	"gain_day" numeric(30, 0) NOT NULL,
	"forfeit" numeric(30, 0) NOT NULL,
	"algo" text NOT NULL,
	"snapshot_sha" text NOT NULL,
	"state" "proposal_state" DEFAULT 'open' NOT NULL,
	"expires_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "schedules" (
	"schedule_id" text PRIMARY KEY NOT NULL,
	"account_id" text NOT NULL,
	"target_node" integer NOT NULL,
	"expiry" timestamp with time zone NOT NULL,
	"state" "schedule_state" DEFAULT 'pending' NOT NULL
);
--> statement-breakpoint
ALTER TABLE "consents" ADD CONSTRAINT "consents_account_id_clients_account_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."clients"("account_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "executions" ADD CONSTRAINT "executions_proposal_id_proposals_id_fk" FOREIGN KEY ("proposal_id") REFERENCES "public"."proposals"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fee_assessments" ADD CONSTRAINT "fee_assessments_account_id_clients_account_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."clients"("account_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fee_collections" ADD CONSTRAINT "fee_collections_assessment_id_fee_assessments_id_fk" FOREIGN KEY ("assessment_id") REFERENCES "public"."fee_assessments"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "network_snapshots" ADD CONSTRAINT "network_snapshots_pd_periods_pd_fk" FOREIGN KEY ("pd") REFERENCES "public"."periods"("pd") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "node_snapshots" ADD CONSTRAINT "node_snapshots_pd_periods_pd_fk" FOREIGN KEY ("pd") REFERENCES "public"."periods"("pd") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "proposals" ADD CONSTRAINT "proposals_account_id_clients_account_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."clients"("account_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "schedules" ADD CONSTRAINT "schedules_account_id_clients_account_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."clients"("account_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "account_scans_segment_idx" ON "account_scans" USING btree ("segment");--> statement-breakpoint
CREATE INDEX "node_events_node_idx" ON "node_events" USING btree ("node_id");--> statement-breakpoint
CREATE UNIQUE INDEX "proposals_pd_account_uq" ON "proposals" USING btree ("pd","account_id");