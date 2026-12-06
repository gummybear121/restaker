CREATE TABLE "holder_alert_state" (
	"account_id" text PRIMARY KEY NOT NULL,
	"pd" integer NOT NULL,
	"state" jsonb NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "holder_alerts" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"account_id" text NOT NULL,
	"kind" text NOT NULL,
	"severity" text NOT NULL,
	"pd" integer NOT NULL,
	"payload" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"acknowledged_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "clients" ADD COLUMN "allowance_remaining" numeric(30, 0);--> statement-breakpoint
ALTER TABLE "clients" ADD COLUMN "allowance_seen_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "holder_alert_state" ADD CONSTRAINT "holder_alert_state_account_id_clients_account_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."clients"("account_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "holder_alerts" ADD CONSTRAINT "holder_alerts_account_id_clients_account_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."clients"("account_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "holder_alerts_account_kind_pd_uq" ON "holder_alerts" USING btree ("account_id","kind","pd");--> statement-breakpoint
CREATE INDEX "holder_alerts_account_pd_idx" ON "holder_alerts" USING btree ("account_id","pd");--> statement-breakpoint
CREATE INDEX "consents_account_ts_idx" ON "consents" USING btree ("account_id","ts");--> statement-breakpoint
CREATE INDEX "fee_assessments_account_pd_to_idx" ON "fee_assessments" USING btree ("account_id","pd_to");--> statement-breakpoint
CREATE INDEX "proposals_account_pd_idx" ON "proposals" USING btree ("account_id","pd");