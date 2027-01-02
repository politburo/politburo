# How does Older keep its place when a clock steps back? (#763)

Read incoming mail and returns in descending workspace log sequence so the existing mailbox indexes can stop at the page limit. Across workspaces compare only the next available rows by time and then workspace id so Older cannot skip mail on a fresh page. [Older still accepts a cursor from before the change](https://github.com/politburo/politburo/issues/763#issuecomment-8299981147) and pages correctly when time and sequence agree, but a clock rollback across that page boundary can hide a message until the next fresh load.

Decided by the [local lead](https://github.com/politburo/politburo/issues/763#issuecomment-8299696791), 2 Jan 2027 UTC.
