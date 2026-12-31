# How does a sender set a collection deadline over HTTP? (#297)

The [agreed split](https://github.com/politburo/politburo/issues/297#issuecomment-8255512589) puts [enforcement](297-enforcement.md) first and keeps it on rollback. For one position or named session, [HTTP send](../design/delivery-and-wake.md#a-limit-on-collecting-a-message) accepts `collectWithin` in whole minutes expressed as milliseconds and records `collectBy` once on both version 4 events alongside the collection mark. Only a limited send adds the duration to its request fingerprint, preserving existing retries and unlimited operation costs.

Decided by the owners, 31 Dec 2026.
