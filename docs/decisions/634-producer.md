# When can a workspace forget a membership report? (#634 step 5)

Only after the directory acknowledges the same role revision and the [pending work](../design/web-view.md#one-inbox-across-workspaces) still matches. Record the revision, mark and alarm with the role change. Send the snapshot after commit and keep newer work intact on either success or failure. While closed, retry only membership. Reading the other due marks and choosing their next wake both wait for reopening.

Check the durable revision on every named applied open. Remember nothing between calls. Seek the last role version per topology in the existing stream index, and stop if the stored revision already covers it. The event store assigns increasing stream versions and increasing workspace sequences on append. The last version of each role stream therefore has that stream’s highest sequence, including an unbind that removes its last holder. The greatest of those sequences covers every topology, independent of name order. Only sending a report needs the full role fold. [Measured reads](../design/runtime-and-deployment.md#opening-a-workspace) stay flat as histories grow.

Decided by the [local lead](https://github.com/politburo/politburo/issues/634#issuecomment-8289767782), 1 Jan 2027 UTC.
