# How does a person check one workspace? (#637 part 4)

Use an [ordinary page](../design/web-view.md#opening-the-team-page) for a single workspace. One request reads a snapshot. Selecting a position or choosing Refresh checks the session and roles again. Reading the tree never opens an exchange or records receipt.

Use the immutable position id in links. A reused name must never make a link show a different session. The server renders the list, disclosure summaries and selected detail together. Browser history can remember the reader’s place but cannot supply a missing position. A later step can add live updates independently of this read.
