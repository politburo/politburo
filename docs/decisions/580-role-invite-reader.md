# How does a role invite identify a group? (#580)

[Version 2 of `RoleInviteIssued`](../design/groups.md#the-events) keeps the team and role so a retry can return the original answer. The target names either the ordered positions from version 1 or a group directly under that team. The group's role must match the invite's. Its positive `appliedIn` version identifies the apply that added it, so a later group with the same key cannot inherit its invites.

A group invite allows any positive safe integer of uses. The ceiling limits simultaneous positions. Each redemption opens a fresh one. Until step 7a, the reader can replay those redemptions but refuses a live group redemption as `role_invite_outdated`. This lets an older release read the log after a rollback without binding a numbered position.

Decided by the lead, 30 Dec 2026.
