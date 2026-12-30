# Which mail can have a collection limit, and which event versions carry it? (#297)

[The collection limit](../design/delivery-and-wake.md#a-limit-on-collecting-a-message) applies to a position or one named session, since a stopped session may never be replaced. A receipt ends the timer, so a session return for expiry always says `taken: false`. To avoid successive versions for changes being designed together, share `MessageStored` version 4 with #571 and `DeliveryReturned` version 4 with #559, settling all three designs before writing either version.

Decided by the owners on #297, 30 Dec 2026.
