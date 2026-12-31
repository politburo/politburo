# What must hold before a sender can set a collection limit? (#297)

The [ruling](https://github.com/politburo/politburo/issues/297#issuecomment-8255512589) accepts three changes. Deploy enforcement alone. HTTP activation may be built and reviewed while it waits, but merges only after the owners confirm enforcement is live. The CLI follows the same rule for activation. Use the next free workspace schema step at merge for nullable `inbox.collect_by`. A workspace opened at that step cannot go back to a release missing it.

The existing [version 4 events](297-collection-limit.md) carry the deadline and the return. A position or one named session can have a limit. A receipt at the deadline itself stops expiry, including for a named session. There is no return in that case. The earliest expiry is one millisecond later. A named session or group position returned for expiry has `taken: false`.

A receive may finish at most 16 expired deliveries in one call, including those behind the cursor. This bounds the number of return commands even for a large backlog. Remaining marks stay due. Exclude all expired uncollected mail from offers, counts and bodies, including mail beyond the cap. Test at 16 and 17. Keep the normal mailbox page size and include no additional query for unlimited mail.

The owners accept two extra metadata rows read on each normal workspace request, including every listener wake. The topology check reads one more row in `sqlite_schema` for the partial index and each open reads migration 32. An alarm that spends a wake adds only the migration read. An idle alarm skips opening. Unlimited operations add no other reads, writes, statements or host calls.

The owners accept a cursor scan past expired mail so a fresh delivery remains visible on that same page. The local Durable Object read 116, 516 and 2,016 rows for 100, 500 and 2,000 expired deliveries in one queue. The scan can grow with the backlog. Return commands stay capped at 16 per receive. Revisit this choice if a backlog outlives the next alarm run in practice.

Decided by the owners, 31 Dec 2026.
