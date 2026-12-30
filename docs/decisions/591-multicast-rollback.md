# When can the first multicast be written? (#591)

The server still writes version 2 while the message model reads versions 1 through 4, so the new reader can ship independently of the admin writer. The count rebuild and the delivery creation policy cannot yet handle a multicast in that log and throw explicitly to prevent lost counts or use of the wrong stamp. Replace both guards before merging the multicast writer in #594 and ship the count rebuild in #592 first so a rollback can still rebuild every count.

Delivery creation also refuses a message with `collectBy` until #297 can carry the instant onto the delivery. The [fixture](../../packages/core/test-support/fixtures/events/MessageStored-v4.json) comes from an upcast today. Add fixtures from the writers as they ship, with #594 for team and selection, #595 for groups and #297 for collection times.

Decided by the lead, 30 Dec 2026.
