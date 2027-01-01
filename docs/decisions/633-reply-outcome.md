# Can a person recover a reply without sending it again? (#633 part 4)

Check for a current role in the reply’s topology before reading closure or the [recorded answer](../design/web-view.md#when-the-answer-is-lost) in that workspace. Use the reply operation’s person-scoped command id and exact request fingerprint so another person or an edited draft cannot recover the answer. Only a matching recorded refusal establishes failure, so keep the draft on denied access, a changed request or an unknown result.

Decided by the lead, 1 Jan 2027 UTC.
