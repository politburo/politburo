# How much history does a workspace open read? (#670)

Use a [migration summary and named-table probe](../design/runtime-and-deployment.md#opening-a-workspace) so an ordinary open costs the same however many steps or tables have been added. A missing or mismatched summary forces a full comparison, but a matching one hides manual edits or deletions in the ledger. The [local host tests](../../packages/host-cloudflare/src/rows-written/rows-written.test.ts) measured these reads at step 32 before and after the change.

| Operation | Total reads before | Total reads after | Metadata before | Metadata after |
| --- | ---: | ---: | ---: | ---: |
| Warm workspace open | 43 | 12 | 32 | 1 |
| Empty receive without waiting | 104 | 28 | 77 | 1 |
| Send to one position | 118 | 42 | 77 | 1 |
| Fetch after handover | 106 | 28 | 79 | 1 |
| Active alarm | 48 | 17 | 33 | 2 |

Decided by the owners, 31 Dec 2026.
