# How does Older keep its place when a clock steps back? (#763)

Read incoming mail and returns in descending workspace log sequence so the existing mailbox indexes can stop at the page limit. Across workspaces compare the recorded times of only the next available rows, breaking ties by workspace id. This keeps each workspace’s rows in order so Older cannot step past an unseen delivery.

Decided by the [local lead](https://github.com/politburo/politburo/issues/763#issuecomment-8299696791), 2 Jan 2027 UTC.
