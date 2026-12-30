# How does an apply keep a position that a join opened? (#579)

In [version 7](../design/groups.md#the-events), `kept` starts with the numbered keys in map order, followed in key order by a key and id for each open group position. Its dotted key names a group kept under the same role, and its id lets the policy find the stream without consulting membership again. The topology can check the group across applies, but a join or a session ending between them appears only in the position’s history.

Decided by the lead, 30 Dec 2026.
