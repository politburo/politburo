# When can a page hear about a change? (#635 part 2)

Only after the command transaction commits. [The handler](../../packages/core/src/handler/handler.ts) considers the fresh decision and its policies together. A rollback, refusal, replay or empty decision sends nothing. A retry of the storage callback starts with a fresh collector. Each person receives at most one hint of each kind per commit. Two commands that return two deliveries can each give a hint.

## Where changes come from

| Write path | Audience in this workspace | Kind |
| --- | --- | --- |
| Send and reply, including every copy made by policy | The personal sender whose conversation changes and each personal recipient | Mail |
| Hand over on receive, report-in, fetch, browser choice, bulk receipt or reply | The personal sender and recipient recorded on the delivery | Read |
| Acknowledge receipt or processing, including choice, marking done and reply | Same parties, even while closed | Read |
| Return on retirement, replacement, drain end or collection expiry | The original personal sender | Return |
| First owner on apply, bind or unbind | The person gaining or losing the role | Access |
| Reassign an owner on takeover, including after removal or reopening | Both the old and new owners | Access |
| Close or reopen, including closure on removal | Current role holders in the workspace | Access |

A reply can therefore give both a read and a mail hint. A position's handover or acknowledgement can change the sender’s visible delivery status. Only a person is a page audience. Listener notices to positions keep their own rules.

Apply, hand-over, ending a drain or session, and group replacement can run return commands immediately. Expired mail can be returned during a mailbox operation or reply. The [due runner](../../packages/core/src/run-due/run-due.ts) also reaches collection expiry, expired drains, retired positions and replaced sessions. It passes the same page host through its storage and wake wrappers. A page failure never counts as a due-work failure.

## Cost and failure

[PageChanges](../../packages/core/src/handler/page-changes.ts) uses the already loaded delivery for a handover or acknowledgement and the fresh events for the other parties. It makes no writes. Only a change to workspace closure needs an extra read with hints enabled. It reads the role streams after commit. Storage alone or the silent default skips even that work. The [choice test](../../packages/core/src/mailbox/personal-inbox.test.ts) compares SQL statements and SQLite changes with and without hints for both a new receipt and an unchanged choice.

A failed lookup or notification cannot undo a commit or change its answer. The core starts each notification independently, handles throws and rejections and never waits for delivery. The host manages the lifetime of asynchronous work. A stalled recipient cannot delay the next notification, a required wake or a command response. Late, missing or repeated hints never supply mail. [The host](635-page-hints.md) must check access before routing, and the next read checks again. Cloudflare still uses the silent default. No transport or event format changes here.

The local lead [approved the split and cost limit](https://github.com/politburo/politburo/issues/635#issuecomment-8290725976) on 1 Jan 2027 UTC.
