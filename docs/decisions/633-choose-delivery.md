# What if another tab already received a chosen delivery? (#633 part 3)

[Choosing mail](../design/web-view.md#opening-mail) records only a missing handover and receipt, together, for the submitted delivery. A receipt or processing acknowledgement already recorded by the recipient makes the choice succeed without more events. Bind the command id to the exact request even on that empty success so a retry cannot acknowledge another delivery.

Keep [personal receipts](../design/delivery-and-wake.md) workspace-wide. The person must hold a role in `topology` at the decision and again on retry. Separately, `expectedTopology` must match the delivery’s stamp. Someone who loses the role where mail arrived can still choose it through a role elsewhere in the workspace. Bind both names with the person, delivery and action. Changing the admission topology requires a new command id. This grants no right to reply.

Decided by the lead, 31 Dec 2026.
