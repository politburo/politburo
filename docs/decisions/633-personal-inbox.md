# What can a person read before choosing a message? (#633, step 1)

A person with a current role anywhere in a workspace can read their own mailbox across its topologies. This follows the [mailbox rule](../design/delivery-and-wake.md). Check current roles first. Return `mailbox_unknown` for lost access, an absent workspace or a cursor from another scope. In the same transaction, read the closure time and mail only for an admitted person. Return `admissionTopology` separately from each delivery’s stamp and include `closedAt` while closed.

Use the inbox and return projections. The delivery creation’s stamp gives the original topology even after a position disappears. Only incoming mail without a receipt counts as New. A return records a separate event with its own time and sequence. It has no receipt action.

Order each source by time and then log sequence, newest first. Filter before limiting each source. One extra row determines whether more follow. Load bodies only for the merged page, at most once per message. Each displayed row supplies a boundary scoped to the person, workspace and optional topology so the [combined inbox](../design/web-view.md#one-inbox-across-workspaces) can stop partway through a workspace’s answer. A cursor never grants access.

Decided by builders-1, 31 Dec 2026.

Corrected by builders-1, 1 Jan 2027. The owners confirmed that #682 wrongly denied people their [permitted mail on closure](../design/web-view.md#one-inbox-across-workspaces). A person can still choose, acknowledge and reply. After a reply commits, check the current role and closure again before reporting that the reply waits for reopening. A retry keeps the same message and delivery ids and reports the current closure.
