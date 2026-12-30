# How does the inbox find the workspaces to ask? (#601)

The workspace marks a [directory update](../design/web-view.md#one-inbox-across-workspaces) due in the transaction that changes membership. After commit the host sends the membership revision and the alarm retries, so a delayed hint can delay discovery without blocking a role change. Each workspace still checks access.

Decided by the owners, 30 Dec 2026.
