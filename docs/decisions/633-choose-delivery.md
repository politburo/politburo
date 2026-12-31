# What if another tab already received a chosen delivery? (#633 part 3)

[Choosing mail](../design/web-view.md#opening-mail) records only a missing handover and receipt, together, for the submitted delivery. A receipt or processing acknowledgement already recorded by the recipient makes the choice succeed without more events. Bind the command id to the exact request even on that empty success so a retry cannot acknowledge another delivery.

Decided by the lead, 31 Dec 2026.
