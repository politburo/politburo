# Which messages can a browser acknowledge together? (#633, item 6)

A bulk receipt covers only the new copies shown when the person pressed the button, so a later arrival stays new. Give each copy its own command id so a person can retry one unconfirmed receipt without repeating the others. A [short-lived report](../design/web-view.md#receipt-reports) carries the result across the redirect so refreshing the page never repeats a write.

Decided by the lead, 1 Jan 2027 UTC.
