# A drain past its limit, to a standing invite's join (#489)

A drain is over once its limit has passed, as the alarm and the session's own calls reckon it, so a position past its limit counts as retired to the join, though the alarm that retires it may run later. This was chosen over waiting for the alarm, since a minute that a late alarm makes wrong would send a session back to be refused again.

Decided by builders-1, 28 Dec 2026.
