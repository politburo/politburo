# What does a second inbox load invalidate? (#633)

A superseded or evicted [turn](631-retry-session.md) loses its mail and its right to update progress. If the person and session still match, offer a scoped Reload inbox link that only reads, leaving the signed-out page for a missing or changed sign-in.

An inline pending reply keeps its signed fields and Check result with the submitted Older cursors on an otherwise empty page so a reader without script can check the original attempt.

Decided by the builders, 1 Jan 2027 UTC.
