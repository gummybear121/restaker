CREATE TABLE "account_scan_segments" (
	"scan_id" bigint NOT NULL,
	"segment" "segment" NOT NULL,
	"loss_per_year" numeric(30, 0) NOT NULL,
	CONSTRAINT "account_scan_segments_scan_id_segment_pk" PRIMARY KEY("scan_id","segment")
);
