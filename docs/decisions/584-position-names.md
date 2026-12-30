# What if a group keeps drawing names already taken? (#584)

After eight unsuccessful draws from fresh ids, [search from the last pair](../design/groups.md#the-events) with one range query per first word. This bounds the search at 256 queries even if only one pair remains. Return no name when all current pairs are taken so step 7a can refuse the join.

Decided by the lead, 30 Dec 2026.
