# When does a device stop receiving push notices? (#601)

Keep [push](../design/web-view.md#push-notifications) working after session expiry so a quiet week cannot silence an escalation. Sign-out, turning push off, a gone endpoint and removal end it silently. A subscription belongs to one person on one browser, so signing in as someone else ends it silently even after expiry. Token renewal or an owner token change ends it with one last notice because the person may still expect mail on that device.

Decided by the owners, 30 Dec 2026.
