# What makes a send a retry? (#641)

[Scope the HTTP id to the person or sending position](../design/web-view.md#when-the-answer-is-lost) so a successor can confirm the same send without sending it twice. Different senders may supply the same id, but each gets a separate internal id and cannot replay another sender’s outcome. Bind the request, including a named recipient’s generation, only for new outcomes because older refusals did not record the request.

Decided by the lead, 30 Dec 2026.
