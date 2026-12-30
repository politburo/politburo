# Which build can read the log after the message writer changes? (#593)

After the first `MessageStored` version 4 write, the oldest rollback target is a build that reads version 4 including `sentWith` and can open the workspace’s schema. An older reader may fail to replay a stored message even though the address is unchanged. The [writer](../design/multicast.md#6-what-does-the-log-keep) uses one version for every send and records only the method the host verified for a person, so the reader must understand that field before the first write.

Decided by the lead, 30 Dec 2026.
