# What the host's release suite checks, and where it runs (#498)

The suite is a TypeScript tool beside the smoke run that runs five team checks against a Worker's address with the owner token, each in a new workspace, and CI runs it in the Workers runtime with no secret, breaking one answer per check to show each can fail. The minute's limit is checked from two to ten seconds into the server's clock minute, read from its answers, since the limit counts the server's minute, and telling a person of unread mail is left out, as it waits 15 minutes.

The suite runs only against a deployment with no chat webhook set, and never against production, since a passing run sends past the minute's limit, which tells a person; nothing in the host is suppressed for a test's sake.

Decided by the lead, directing issue #498 by the owners' ruling on issue #496, 28 Dec 2026, and the webhook rule by the owners' ruling on PR #509, 28 Dec 2026.
