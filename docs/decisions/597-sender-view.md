# Who can see all deliveries of one message? (#597)

Only the original sender with current access to the topology can use `fetch_sent`. Check the sender’s identity, the generation for a session and the topology recorded on the message or its delivery stamps. A recipient, another owner and a later generation all get the same answer as for an unknown id. A draining session can still check its mail during handover.

Use a separate read so the paged list stays session-only. Read the [stored address and delivery ids](../design/multicast.md#8-how-does-a-client-see-it) and the state of each delivery in one transaction. This preserves the original audience through membership changes. Show the last recorded state until a return supplies its reason and whether the recipient acknowledged receipt. People appear by role. The response omits the body and personal ids.

Decided by builders-1, 31 Dec 2026.
