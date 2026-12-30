# Which mail can have a collection limit, and which event versions carry it? (#297)

[The collection limit](../design/delivery-and-wake.md#a-limit-on-collecting-a-message) applies to a position or one named session, since a stopped session may never be replaced. The [owners’ correction](https://github.com/politburo/politburo/issues/297#issuecomment-8211877313) lets #559 and #571 proceed independently. `DeliveryReturned` version 4 is shared with #559 alone and adds `collection_expired` for both recipients (`taken: false` for a session), `MessageStored` version 4 carries optional `collectBy` alongside #571’s changes, and `DeliveryCreated` version 4 is #297’s alone.

Decided by the owners on #297, 30 Dec 2026.
