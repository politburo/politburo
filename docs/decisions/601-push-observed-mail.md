# Does a session’s receipt silence an observer’s push notice? (#601)

Under All, [keep observed mail eligible](../design/web-view.md#push-notifications) even after the receiving session acknowledges it. Its receipt tells us nothing about what the observer has seen. Sessions usually acknowledge within seconds, so dropping those deliveries during the proposed 30-second wait would defeat All.

Decided by the owners, 30 Dec 2026.
