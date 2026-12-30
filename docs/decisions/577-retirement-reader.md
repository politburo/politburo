# How does a reader know why a position retired? (#577)

A version 1 retirement upcasts to `earlier` so the preceding state still distinguishes an apply from a drain ended by hand-over, an owner or expiry. Version 2 can also record the cause and generation of a session ending outside a drain. [The reader](../design/groups.md#the-events) ships first so a rollback can load both versions before step 7b switches every retirement to version 2.

Decided by the owners on 30 Dec 2026 for [groups](../design/groups.md#what-the-owners-decided).
