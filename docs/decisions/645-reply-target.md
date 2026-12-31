# Who can receive a reply? (#645)

Include the reviewed target in the [reply](../design/web-view.md#replying-in-one-operation) so the handler can declare its reads and bind the target and source delivery to the command id. After checking the caller can receive the source, compare the claimed position and generation with the recorded sender and address only that exact session. A person marker cannot route mail because addressing a role could reach other people.

Decided by the lead, 31 Dec 2026.
