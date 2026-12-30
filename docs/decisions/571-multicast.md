# Who receives a multicast? (#571)

The [proposal](../design/multicast.md) fixes the recipients at send time and records a delivery for each session, so a replacement cannot inherit the message. A directive or inform can reach up to 30 other sessions if every check passes, with duplicate work an accepted risk despite confirmation and the recipient count. Under [the ruling on #297](https://github.com/politburo/politburo/issues/297#issuecomment-8211549864), multicast (#571), collection limits (#297) and groups (#559) share version 4 of `MessageStored` and version 4 of `DeliveryReturned`, with a reader for all three before any writer.

The [maintainer decided on directives](https://github.com/politburo/politburo/pull/572#issuecomment-8211800034) on 29 Dec 2026. The owners settled the [other seven questions](https://github.com/politburo/politburo/pull/572#issuecomment-8211493702) on 30 Dec 2026.
