# How does an alarm know which workspace to report? (#634 part 3)

[Workspace step 34](../design/web-view.md#one-inbox-across-workspaces) creates an empty table for one row. The later producer will store the validated name of the workspace object with the last role revision it scheduled, so an alarm without a name can use that identity and distinguish revision zero from no initial report. Once a workspace opens at step 34, step 33 refuses it even while the table is empty, so fix forward.

Decided by the owners, 1 Jan 2027 UTC.
