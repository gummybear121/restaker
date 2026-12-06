CREATE TABLE "operator_controls" (
	"key" text PRIMARY KEY NOT NULL,
	"enabled" boolean NOT NULL,
	"reason" text NOT NULL,
	"changed_at" timestamp with time zone NOT NULL,
	"changed_by" text NOT NULL,
	CONSTRAINT "operator_controls_key" CHECK ("operator_controls"."key" IN ('proposals', 'fee_pulls'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX "proposals_one_open_per_account_uq" ON "proposals" USING btree ("account_id") WHERE "proposals"."state" = 'open';