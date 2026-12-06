# Architecture decision records

One record per decision in build plan Section 3 (Phase 1 task A2), plus decisions and findings that came
up while building. A record is changed only by a later record that supersedes it.

| ADR                                           | Decision                                                            | Status                               |
| --------------------------------------------- | ------------------------------------------------------------------- | ------------------------------------ |
| [0001](0001-holder-signs-every-move.md)       | The holder signs every move; direct wallet signature default        | Accepted, gated by V1/V3/V5          |
| [0002](0002-success-fee-via-allowance.md)     | 15% of extra reward for 12 months via a capped allowance            | Accepted, gated by V4/V7 and counsel |
| [0003](0003-wf-v1-allocation.md)              | wf-v1: water-filling with buffer, hysteresis and move limits        | Accepted, forfeit gated by V8        |
| [0004](0004-data-sources-and-archive.md)      | Paid mirror primary, public fallback, own daily archive             | Accepted, Hgraph gated by V13        |
| [0005](0005-llm-explains-only.md)             | The LLM explains; it never computes or moves money                  | Accepted, pricing gated by V17       |
| [0006](0006-kms-keys.md)                      | Keys in AWS KMS, Ed25519 default, ECDSA recipe as alternative       | Accepted, gated by V11               |
| [0007](0007-package-layout.md)                | Separate packages because the SDK versions conflict                 | Accepted, gated by V12               |
| [0008](0008-compliance-posture.md)            | Holder decides, public rule, fees wait for counsel                  | Accepted, fees gated by counsel      |
| [0009](0009-product-name.md)                  | Restaker is a working name until the name checks are done           | Open; kept for now (ADR-0014)        |
| [0010](0010-integer-tinybar-lossless-json.md) | Integer tinybar everywhere; lossless JSON for mirror data           | Accepted                             |
| [0011](0011-snapshot-timing-and-t.md)         | Snapshot timing; only the published R until V10 settles T           | Accepted, T provisional (V10)        |
| [0012](0012-min-gain-excludes-0.0.8.md)       | Min-gain rule excludes 0.0.8 and 0.0.34 that Section 7.5 counts     | **Proposed, owner to decide**        |
| [0013](0013-backfill-by-rate-oracle.md)       | Back-fill past node rates by rate oracle; the mirror has no history | Accepted; go given 2026-12-06        |
| [0014](0014-owner-decisions-2026-12-06.md)    | Owner decisions: hashing, V16 tool, crawl, back-fill, name          | Accepted                             |
