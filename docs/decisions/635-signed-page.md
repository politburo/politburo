# What can the page remember between hints? (#635 part 4)

[The ruling](https://github.com/politburo/politburo/issues/635#issuecomment-8290725976) puts the snapshot in the tab. A server-side object would need a binding, storage, migration and expiry work. A signed value needs none of those. The [host](../../packages/host-cloudflare/src/browser-inbox/page-snapshot.ts) and [page model](../../packages/web/src/inbox/page-keys.ts) are exercised in tests only. No page connects yet.

## Scope and lifetime

Authenticate the current browser session before signing or opening a value. Use the existing form proof key under a separate purpose. Bind the exact filter and starting cursors, the person, the tab’s page id and the payload. Send the value in the body of a same-origin POST. Never include it in an address. Refuse an invalid value or a changed scope and offer an ordinary checked refresh. A snapshot grants no authority to read, subscribe or act.

Signing leaves the payload readable. Only admitted answers can supply workspace names. A pending name makes coverage incomplete without identifying the missing workspace. Keep a workspace’s starting cursor, cursor scope, unread count and one truncation flag. Keep at most 100 delivery keys in inbox order, each with a workspace index, delivery id, timestamp and sequence. The first 50 are the most the page can show. A prefix length records how many still have text on the page. Never include message text, people, selection, topology names, raw discovery results, session ids or form data.

Sign-out and expiry end use of all tabs on the next session check. Nothing needs cleanup on the server. An old valid value can show its own reader a stale count until the next refresh. The server cannot detect replay without keeping state. Each tab serialises reads, coalesces pending hints by workspace and accepts only the active request’s next revision. A cancelled request and its retry may start at the same revision, so matching the number alone would accept a late answer.

## What if rows disappear?

The [gap ruling](https://github.com/politburo/politburo/issues/635#issuecomment-8291993747) covers a page where A supplies the visible 50, B supplies the next 50 and C has older rows. Losing A removes its rows, unread count and cursor immediately. The keys prove B’s order but the tab lacks B’s text. Offer Refresh. Losing B too leaves no keys and C’s truncation flag. Show “Coverage incomplete” with Refresh. Never present an empty inbox in that case.

After replacing one answer, if another workspace has omitted keys, the last retained key bounds the proven prefix. An older fresh row cannot pass an unknown one. Keep only the provable rows. When 50 keys remain proved, truncation alone does not raise a warning. Older advances only through rows actually shown. If none were shown it cannot advance. Only the person’s explicit Refresh reads the other workspaces.

## Size and checks

[Measured wire lengths](https://github.com/politburo/politburo/issues/635#issuecomment-8292141820) include base64url encoding, the separator and the proof. The [fixture](../../packages/host-cloudflare/src/browser-inbox/page-snapshot.test.ts) uses 64-character names, ids and cursor scopes, maximum-width integers, a boundary in every workspace and the widest row indexes. At 50 workspaces, the ten with single-digit indexes have no rows. This also makes every flag the wider JSON value, false.

| Workspaces | Keys | Bytes |
| ---: | ---: | ---: |
| 1 | 50 | 7,435 |
| 5 | 100 | 15,536 |
| 50 | 100 | 27,309 |

Decline a value over 32,000 bytes on either side. Fall back to an ordinary refresh. A hundred-workspace fixture checks that path. To repeat the real hour of silence and directory eviction with two tabs, run `POLITBURO_PAGE_SAMPLE=hour pnpm exec vitest run page-snapshot.test.ts -t 'resumes two'`. The ordinary test omits only the hour of waiting.
