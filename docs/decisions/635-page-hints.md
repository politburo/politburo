# What can the core tell an open page? (#635 part 1)

Give [page hints](../../packages/core/src/page-hints/page-hints.ts) their own host interface because an open page belongs to a person and a waiting receive belongs to a position. A hint names only the person and kind of change, so the page needs a fresh authorised read. A host without [live pages](../design/web-view.md#live-changes-and-sleep) passes `silentPageHints`.

The local lead [approved this split](https://github.com/politburo/politburo/issues/635#issuecomment-8290725976) on 1 Jan 2027 UTC.
