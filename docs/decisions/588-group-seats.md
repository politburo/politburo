# How does a standing join find its group seats? (#588)

Declare the positions the invite last joined. In the transaction read the open group members and intersect them with the last joins of this invite and every predecessor. If the declared list differs, abort before deciding and retry with the current list up to three times. Exhaustion throws without storing a refusal. The same check protects replacement issuance. A new generation on an unchanged list needs no retry because the transaction loads the bindings and their last contacts again.

Count every open member against the ceiling and only this chain’s members against seats. A returning harness can keep its silent position. A different session gets a new name, even when it displaces a silent session. The old position retires first, with its returns marked in the same transaction.

Every issue now writes version 2. Roll back only to the [reader](588-standing-replay.md) or later. The reader replays committed joins and refuses new group standing joins.

Decided by the implementing builder, 31 Dec 2026.
