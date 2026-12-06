CREATE TABLE "node_flag_suggestions" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"node_id" integer NOT NULL,
	"flag" text DEFAULT 'leaving' NOT NULL,
	"event_id" bigint,
	"reason" text NOT NULL,
	"source" text NOT NULL,
	"suggested_at" timestamp with time zone NOT NULL,
	"state" text DEFAULT 'open' NOT NULL,
	"reviewed_by" text,
	"reviewed_at" timestamp with time zone,
	"review_reason" text,
	CONSTRAINT "node_flag_suggestions_flag" CHECK ("node_flag_suggestions"."flag" IN ('leaving')),
	CONSTRAINT "node_flag_suggestions_state" CHECK ("node_flag_suggestions"."state" IN ('open', 'confirmed', 'rejected')),
	CONSTRAINT "node_flag_suggestions_review" CHECK (("node_flag_suggestions"."state" = 'open') = ("node_flag_suggestions"."reviewed_by" IS NULL AND "node_flag_suggestions"."reviewed_at" IS NULL))
);
--> statement-breakpoint
ALTER TABLE "ledger_outbox" ADD COLUMN "queued_at" timestamp with time zone DEFAULT now();--> statement-breakpoint
ALTER TABLE "node_events" ADD COLUMN "pd" integer;--> statement-breakpoint
ALTER TABLE "node_events" ADD COLUMN "source" text DEFAULT 'archive' NOT NULL;--> statement-breakpoint
ALTER TABLE "node_events" ADD COLUMN "fields" text[] DEFAULT '{}'::text[] NOT NULL;--> statement-breakpoint
ALTER TABLE "node_events" ADD COLUMN "detail" jsonb;--> statement-breakpoint
ALTER TABLE "node_events" ADD COLUMN "event_key" text;--> statement-breakpoint
ALTER TABLE "node_events" ADD COLUMN "observed_at" timestamp with time zone DEFAULT now() NOT NULL;--> statement-breakpoint
ALTER TABLE "node_flag_suggestions" ADD CONSTRAINT "node_flag_suggestions_event_id_node_events_id_fk" FOREIGN KEY ("event_id") REFERENCES "public"."node_events"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "node_flag_suggestions_event_uq" ON "node_flag_suggestions" USING btree ("event_id");--> statement-breakpoint
CREATE INDEX "node_flag_suggestions_open_idx" ON "node_flag_suggestions" USING btree ("node_id") WHERE "node_flag_suggestions"."state" = 'open';--> statement-breakpoint
CREATE UNIQUE INDEX "node_events_event_key_uq" ON "node_events" USING btree ("event_key");