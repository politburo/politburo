# Which charter stays when two fetches cross? (#611)

The first admin binding can change a charter without changing its topology version, so a [fetch that asks](../design/mcp-tool-surface.md#peoples-mailboxes) gets the workspace sequence of the original handover, even on retry. Within a session the higher version wins, then a known sequence beats a missing one, then the higher sequence wins. Fetch, enrol and join hold the same file claim while reading, comparing and replacing the charter so a delayed fetch or an unsequenced report-in retry cannot overwrite the winner.

Decided by the lead, 30 Dec 2026.
