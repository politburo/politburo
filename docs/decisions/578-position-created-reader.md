# How does a reader know what opened a position? (#578)

`PositionCreated` version 2 adds `origin`, an apply's or a join's with its group, drawn name and invite, and version 1 upcasts to the apply's. The schema refuses a join whose key is not its group's key, a dot and the drawn name, or whose team is not the group's, since no join writes one, and `parsePositionKey` takes a group's key, two names joined by a dot. [The reader](../design/groups.md#the-events) ships first, and every position is still created at version 1 until step 7a writes version 2.

Decided by the owners on 30 Dec 2026 for [groups](../design/groups.md#what-the-owners-decided); the author chose the schema's check of a join's key and team, 30 Dec 2026.
