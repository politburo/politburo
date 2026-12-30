# Who receives a multicast? (#571)

The [proposal](../design/multicast.md) fixes the recipients at send time and records a delivery for each session, so a replacement cannot inherit the message. A directive or inform can reach up to 30 other sessions if every check passes, with duplicate work an accepted risk despite confirmation and the recipient count. Under [the owners’ correction on #297](https://github.com/politburo/politburo/issues/297#issuecomment-8211877313), multicast shares only `MessageStored` version 4 with #297, which adds an optional `collectBy` time. Multicast changes neither `DeliveryCreated` nor `DeliveryReturned`.

The [maintainer decided on directives](https://github.com/politburo/politburo/pull/572#issuecomment-8211800034) on 29 Dec 2026. The owners settled the [other seven questions](https://github.com/politburo/politburo/pull/572#issuecomment-8211493702) on 30 Dec 2026.
