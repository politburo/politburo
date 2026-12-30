# What does an open inbox keep running? (#601)

Use [hibernating sockets](../design/web-view.md#live-changes-and-sleep) for visible workspaces and the directory so an idle page needs no polling. Start with four workspace reads at once, two seconds per read and five per page, then measure idle traffic and partial results before tuning them.

Decided by the owners, 30 Dec 2026.
