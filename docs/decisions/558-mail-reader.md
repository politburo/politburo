# Which roles does a message to the people count? (#558)

The send in step 5 will record each role held at send time once in the version 3 `MessageStored` address, with `owner` before `admin` when both are held. Replay needs that decision because one person can hold both roles and receive just one delivery as an owner. [The reader](../design/mcp-tool-surface.md#peoples-mailboxes) ships first so a rollback from step 5 can still load the mail and rebuild its counts.

Decided by the owners, 30 Dec 2026.
