# Why does a group session have its own end command? (#586)

[Ending a group session](../design/groups.md#the-model) uses `end_session`, so an older `end_drain` can never cut off an active session. Only an owner or admin of the named topology can end an active group position, and a retry checks that authority again under a separate command id scope. A position retired without a drain disappears from the list, while its name stays reserved.

Decided by the lead, 31 Dec 2026.
