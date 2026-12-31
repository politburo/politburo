# When can a removed group return? (#587)

Removing a [group](../design/groups.md#lowering-the-ceiling-and-removing-it) drains its open positions unless the apply terminates them. The plan covers each member and its ending, so a join or departure before the apply invalidates that plan.

A draining member still belongs to the removed group. The same group key can return only after its last drain ends. Until then there is no new ceiling to count those sessions against. Lowering the ceiling of a group that remains in the file ends no sessions.

Decided by the lead, 31 Dec 2026.
