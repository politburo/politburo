# What must a rollback read after a standing join? (#588)

A retry reads the events of the original command. A numbered join or a return to the same group seat records redemption and binding. Opening a position inserts its creation before the binding. Replacing another position also inserts its retirement immediately before creation. The retirement names the old stream and the session it ends. The redemption names the new stream at generation one. Its optional `replaced` field remains for a previous generation of the **same** position.

Ship this [reader](../design/groups.md#joining) first. Wait for owner confirmation that it is live before shipping the writer. Rolling back to this reader preserves retries of committed joins while refusing new group standing joins. No new event version or storage step is needed for replay.

Decided by the lead, 31 Dec 2026.
