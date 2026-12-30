# How does a reader know what opened a position? (#578)

`PositionCreated` version 2 adds `origin`, an apply's or a join's with its group, drawn name and invite, and version 1 upcasts to the apply's. `parsePositionKey` takes a group's key, two names joined by a dot, which the schema allows only with a join's origin whose key is its group's key and drawn name and whose team is its group's, so version 1, and version 2 with an apply's origin, refuse it as version 1 did before. [The reader](../design/groups.md#the-events) ships first, and every position is still created at version 1 until step 7a ([#585](https://github.com/politburo/politburo/issues/585)) writes version 2.

Decided by the owners on 30 Dec 2026 for [groups](../design/groups.md#what-the-owners-decided); the author chose the schema's check of a join's key and team, 30 Dec 2026.
