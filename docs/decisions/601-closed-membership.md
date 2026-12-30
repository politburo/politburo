# Which work continues after a workspace closes? (#601)

The [shared alarm](../design/web-view.md#one-inbox-across-workspaces) retries only membership reports while the workspace is closed. People can still read their mail there, so a lost directory update must not hide it until reopening.

Decided by the lead, 30 Dec 2026, subject to the owners’ review.
