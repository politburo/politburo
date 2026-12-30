# What protects a repeated send? (#601)

Use ordinary fields for review and paging because the server checks the caller and the selection again. [Compare the submitted request](../design/web-view.md#when-the-answer-is-lost) with the one stored for its command id so a lost response can be recovered without sending twice or claiming different text was sent.

Decided by the owners, 30 Dec 2026.
