# What can the core tell an open page? (#635 part 1)

A [page hint](../../packages/core/src/page-hints/page-hints.ts) names one person in the current workspace and one kind of change. Mail, a return, a change to read state or a change to access can each make a view stale. A host that has no live connections passes `silentPageHints`. The Cloudflare host uses this default.

A position can have a waiting receive while a person has a page open. Keep their notices separate. `Notify` still addresses a position. A page hint carries no content, delivery id or grant. A host checks access before routing a hint and the page needs a fresh authorised read even if the hint arrives immediately. A lost, late or repeated hint leaves stored mail unchanged.

This step adds the contract and a recording fake. Sending after commit and connecting [visible pages](../design/web-view.md#live-changes-and-sleep) follow separately.

The local lead [approved this split](https://github.com/politburo/politburo/issues/635#issuecomment-8290725976) on 1 Jan 2027 UTC.
