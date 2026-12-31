# When does a team send declare the positions it reads? (#594)

A join can commit between two transactions. Reading the team before the send would miss that join, and expanding a retry could deliver the same message to different sessions.

On a fresh command, `handle` allows one further declaration of reads inside its transaction. The handler can use only its initial reads and write-side indexes to name those streams. The send checks the caller, then takes the exact team's numbered positions from the applied topology and its open group positions from `group_positions`. It declares their position streams before loading their bindings. The initial write declaration stays fixed. An explicit list already names every position, so it needs no discovery.

The request fingerprint binds the team path or the supplied list in request order, including each generation. It leaves out the resolved bindings. A retry checks the original caller and request and skips discovery. The [recorded entries](../design/multicast.md#6-what-does-the-log-keep) fix the delivery order, recipients and authority on replay.

Decided by builders-4 with the lead, 31 Dec 2026.
