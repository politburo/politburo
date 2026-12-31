# When can a session leave a group? (#586)

A session in a [group](../design/groups.md#the-events) can hand over without waiting for a drain, and an owner or admin can end it. Every retirement uses version 2, so the log distinguishes a group session ending at its current generation from an apply or the end of a drain. Every open delivery goes back to its sender with the generation and whether the session took it, because no later session inherits the position.

Decided by the owners for [groups](../design/groups.md#what-the-owners-decided), 30 Dec 2026.
