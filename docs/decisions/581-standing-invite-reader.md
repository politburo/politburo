# What does a standing invite to a group record? (#581)

[Version 2](../design/groups.md#the-events) keeps the replacement chain for all three covers so a join can declare its streams before loading them. A group cover records the key, role, apply that added it, seats and permission to direct, with the ceiling checked at issue and the reader accepting 1 to 100 seats or just one with that permission. Until step 9 writes these invites, the reader replays redemptions but refuses live group joins as `standing_invite_outdated` and numbered replacements as `standing_invite_replacement_elsewhere`.

Decided by the lead, 30 Dec 2026.
