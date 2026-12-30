# Who can inspect mail between sessions? (#601)

The [web view](../design/web-view.md#what-a-page-reads) checks `read_threads` over both positions for each delivery. This keeps an admin with the grant on the same footing as an owner while excluding personal mail, even in a mixed audience.

Decided by the owners, 30 Dec 2026.
