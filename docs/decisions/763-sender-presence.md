# Whose presence can an inbox row report? (#763)

Keep the recorded sender and generation, but report the current holder’s presence for that same immutable position so the reader knows whether the position is active now. Check the tree’s access rule and batch only the distinct bound senders on this page. Omit the signal without a matching contact for the current generation, since a previous holder’s activity cannot establish the new holder’s presence.

Decided by the [local lead](https://github.com/politburo/politburo/issues/763#issuecomment-8299686197) and the team lead, 2 Jan 2027 UTC.
