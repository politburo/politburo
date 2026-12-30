# Which recipient does a group return name? (#582)

[Version 4](../design/groups.md#the-events) reserves `group_position` for mail addressed to the position and keeps `session` for mail addressed to one generation. Either may give `replaced` when a standing join retires the position, while only a named session can give `session_replaced` when the same position binds a later generation. A group position opens with a session and cannot give `no_session`. Collection expiry requires uncollected mail, so a named session or group position may give `collection_expired` only with `taken: false`.

For a group position’s return the inbox records the session in the returned row so `sent` and `fetch-return` show the same generation without changing the schema or earlier rows.

Decided by the lead, 30 Dec 2026.
