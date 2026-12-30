# How are multicast sends counted, and where is the count of others kept? (#592)

The count rebuild reads each entry a multicast recorded as one send from its sender to that session's position, the same rows the single sends to those positions write, so the pair and sender bounds see a multicast to three as three sends and a team or group is never resolved again on replay. Places not taken still come from the delivery events alone. The number of others a message went to, its deliveries less one, is a query model of its own, `message_others`, over the message streams, filled from the log on the open that creates its table and kept by every send after it; no decision reads it, and step 6 shows it to a client.

Decided by builders-3 under the lead's directive of 30 Dec 2026, from [what the log keeps](../design/multicast.md#6-what-does-the-log-keep).
