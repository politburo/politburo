# How much history does a workspace open read? (#670)

The [owners’ ruling](https://github.com/politburo/politburo/issues/670#issuecomment-8266590682) keeps the numbered ledger. Alongside it, `migrate` maintains one row in `migration_summary`. Format 1 stores the step count and SHA-256 of the UTF-8 JSON array containing the format number and the ordered array of step triples. Each triple holds the step number, name and ordered SQL strings, preserving whitespace. Validate numbering and compute this on every call before opening the transaction. This costs CPU proportional to the text. Nothing is cached between calls.

An exact match of all three fields skips the history read. A missing table or row, an unknown format or any other mismatch takes the original comparison path. Reject newer history, a gap or an edited released step. Run the missing suffix and check the completed ledger before updating the summary. The DDL, ledger and summary share one transaction. A failed refresh leaves the old state intact.

**Compatibility and limits.** A pre-summary workspace pays for one full comparison. No numbered step changes. An earlier release reads the same ledger, sees its steps already applied or refuses newer storage. Only `migrate` writes the ledger. An ordinary open no longer detects a row changed or deleted by hand while the summary still matches. A change of steps forces comparison again. A shorter valid prefix still looks like older storage. There are no triggers, dirty flags or extra history checks. Directory migrations are independent.

Before opening, ask `pragma_table_info('events')` for one column. When it exists, seek the first topology stream event as before. The probe creates nothing in untouched storage and propagates storage failures.

## Local workspace host measurements

The [row tests](../../packages/host-cloudflare/src/rows-written/rows-written.test.ts) sum the platform’s SQL cursor counters. The baseline is step 32 at 9a01bca. The ordinary calls include all their other work. Opening metadata includes the named probe and migration lookup. An active alarm also checks for a workspace table.

| Operation | Total reads before | Total reads after | Metadata before | Metadata after |
| --- | ---: | ---: | ---: | ---: |
| Warm workspace open | 43 | 12 | 32 | 1 |
| Empty receive without waiting | 104 | 28 | 77 | 1 |
| Send to one position | 118 | 42 | 77 | 1 |
| Fetch after handover | 106 | 28 | 79 | 1 |
| Active alarm | 48 | 17 | 33 | 2 |

The warm open still issues ten statements and writes zero rows. Eleven reads check projections and indexes. The named probe costs zero rows whether the table is absent or present. The summary lookup costs one row whether the singleton is absent or present. Adding 64 unrelated tables and 64 indexes changed neither figure. Separate assertions grow the schema by one table, one index and one migration step, measuring again after the upgrade. A new projector or a rebuild can still cost additional reads.

Decided by the owners, 31 Dec 2026.
