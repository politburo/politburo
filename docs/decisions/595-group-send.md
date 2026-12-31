# How does a group send find its recipients? (#595)

Two entries in the same team can share a role. After checking the sender, a fresh send queries `group_positions` by topology and exact group key inside the [transaction that declares the streams](594-team-reads.md). It leaves out the sender’s position and checks each bound session under the same grants and limits as a team send.

The command fingerprint includes the group key. A retry uses the original outcome. The [version 4 event](../design/multicast.md#6-what-does-the-log-keep) keeps the group key, sessions and stamps so a later join or departure cannot change the audience.

Decided by builders-1, 31 Dec 2026.
