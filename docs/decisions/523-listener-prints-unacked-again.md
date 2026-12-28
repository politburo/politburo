# How a session sees again mail it was shown and did not ack (#523)

Before its first receive, `listen` prints again each notice up to its cursor whose receipt this session has not acked, and each return it printed that `fetch-return` has not fetched, since a line printed as a run stopped, or lost behind a filter, reached nobody while the cursor moved past it. A notice printed again is held back for ten minutes from that showing, so a monitor that re-arms a `--once` run is not shown it at every arming, while the first print starts no window, so a notice lost as its run stopped comes back at once; `inbox --unread` lists the same notices from the whole mailbox, and `inbox --all` marks them `not-acked`. What `enrol` or `join` prints at report-in counts as shown there, which the lead is told in the pull request, as it was not in the ruling.

Decided by the lead and the owners, directing issue #523, 28 Dec 2026.
