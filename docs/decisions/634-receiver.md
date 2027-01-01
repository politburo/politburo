# What does the directory acknowledge after a lost answer? (#634 part 4)

Return the highest role revision held for the [workspace](../design/web-view.md#one-inbox-across-workspaces). A first or newer report changes only the differing pairs and records the revision in the same transaction. An equal or older report writes nothing. A late absence probe can settle only a pending name, so it cannot undo even a revision zero report. These hints grant no access.

Decided by the builders under the lead’s ruling, 1 Jan 2027 UTC.
