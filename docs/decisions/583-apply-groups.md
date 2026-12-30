# What does an apply reserve for a group? (#583)

Every apply writes [version 7](../design/groups.md#the-events), and a group’s ceiling counts toward the topology’s 1,000 places. The [byte budget](54-apply-budget.md) counts the document, `groups`, `kept` and `groupsRetired` as recorded because unused places have no ids. When joins arrive, #585 must reserve the key and longest id for each open position in `kept`, and #587 must count the ids retired with a group.

Decided by the lead, 30 Dec 2026.
