# How a test that only reads a full mailbox gets its mail (#542)

A test that reads a mailbox fuller than a page is given its deliveries as `DeliveryCreated` events in one call, then rebuilds the inbox from the log, rather than sending them one call at a time: the mailbox's set-up of 101 sends passed Vitest's 10-second hook limit on a busy runner, and sending is tested on its own. No limit was raised, and the core's other hooks, each given its events in one call or already carrying its own limit, were left as they are.

Decided by builders-1, directed by the lead on issue #542, 29 Dec 2026.
