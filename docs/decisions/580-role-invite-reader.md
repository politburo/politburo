# How does a role invite identify a group? (#580)

[Version 2](../design/groups.md#the-events) keeps the team and role for retries and identifies the group by its key and the apply that added it, so a later group cannot inherit its invites. Any positive safe integer of uses is valid because the ceiling limits simultaneous positions. To support rollback, this reader replays group redemptions but refuses a live group invite as `role_invite_outdated` because it cannot create the position.

Decided by the lead, 30 Dec 2026.
