# Who receives a multicast? (#571)

The [proposal](../design/multicast.md) fixes the recipients at send time and records a delivery for each session, so a replacement cannot inherit the message. It allows one message to at most 30 other sessions, refused in full if any recipient fails a check. Under [the ruling on #297](https://github.com/politburo/politburo/issues/297#issuecomment-8211549864), multicast (#571), collection limits (#297) and groups (#559) share version 4 of `MessageStored` and version 4 of `DeliveryReturned`, with a reader for all three before any writer.

Decided by the owners on [30 Dec 2026](https://github.com/politburo/politburo/pull/572#issuecomment-8211493702), except whether a multicast may direct, which awaits the maintainer.
