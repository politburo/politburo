# How does a delivery read its collection deadline? (#616)

Version 4 of `DeliveryCreated` adds an optional [collection deadline](../design/delivery-and-wake.md#a-limit-on-collecting-a-message) for a position or a named session, at or after the delivery's `occurredAt`. Versions 1 through 3 upcast without a deadline, and a version 4 deadline stays in the delivery state without changing decisions or inbox rows. This step still writes version 2, so it can roll back until the first version 4 creation reaches a log, after which every server reading it needs this reader.

Decided by the owners in [#297](297-collection-limit.md) and [#616](https://github.com/politburo/politburo/issues/616), 30 Dec 2026.
