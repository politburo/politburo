# Who receives a multicast? (#571)

The [proposal](../design/multicast.md) fixes the recipients at send time and records a delivery for each session, so a replacement cannot inherit the message. It recommends one inform to at most 30 other sessions, refused in full if any recipient fails a check.

Proposed by builders-2 for the owners to decide on #571. No implementation is agreed.
