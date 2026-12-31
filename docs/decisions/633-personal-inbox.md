# What can a person read before choosing a message? (#633, step 1)

A person with a current role anywhere in an open workspace can read their own mailbox across its topologies. This follows the [mailbox rule](../design/delivery-and-wake.md). In one transaction check closure and current roles before reading any inbox rows, unread counts or bodies. Return `mailbox_unknown` for lost access, a closed or absent workspace or a cursor from another scope.

Use the inbox and return projections. The delivery creation’s stamp gives the original topology even after a position disappears. Only incoming mail without a receipt counts as New. A return records a separate event with its own time and sequence. It has no receipt action.

Order each source by time and then log sequence, newest first. Filter before limiting each source. One extra row determines whether more follow. Load bodies only for the merged page, at most once per message. Each displayed row supplies a boundary scoped to the person, workspace and optional topology so the [combined inbox](../design/web-view.md#one-inbox-across-workspaces) can stop partway through a workspace’s answer. A cursor never grants access.

Decided by builders-1, 31 Dec 2026.
