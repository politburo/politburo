# Which build can read the log after the message writer changes? (#593)

After the first `MessageStored` version 4 write, the oldest rollback target must read version 4 including `sentWith` and open the workspace’s schema, or replay can fail even on an existing address. The [writer](../design/multicast.md#6-what-does-the-log-keep) keeps one authority stamp and one recipient list for every allowed address and records `sentWith` only for a person, from the method the host verified. Team, group and selection addresses stay closed, no collection deadline is written and the [delivery writer](628-delivery-writers.md) stays at version 4.

Decided by the lead, 30 Dec 2026.
