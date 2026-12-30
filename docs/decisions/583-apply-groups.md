# What does an apply reserve for a group? (#583)

Every apply writes [version 7](../design/groups.md#the-events), even without groups. A ceiling counts toward the topology’s 1,000 places, but [the byte budget](54-apply-budget.md) counts the document, `groups`, `kept` and `groupsRetired` as recorded and reserves no ids for future joins. When joins arrive, #585 must reserve the key and longest id for each open position carried in `kept`, and #587 must count the ids retired with a group.

An empty group can change role or ceiling or be removed. Until the join index exists, plan and apply check `group_role_changed` against the last apply’s recorded open positions. The first page of a person’s list and the plan show groups separately so existing position cursors and change kinds stay valid.

Decided by the lead, 30 Dec 2026.
