# What can a version 4 message record before the writer ships? (#591)

The [reader](../design/multicast.md#6-what-does-the-log-keep) keeps every version 3 address and its single stamp, including the roles held at send time for a people address. A team path, a group key in position key form or an explicit selection instead records one to 30 session deliveries in strictly increasing position id order, each with its own generation and authority stamp and a unique delivery id, so replay need never consult membership. Only position and named session mail may carry #297’s optional `collectBy` instant, since the owners excluded teams and groups and left selections open.

Decided by the owners on [#297](https://github.com/politburo/politburo/issues/297#issuecomment-8211549864) and [#571](571-multicast.md), with the lead settling the stored forms and excluding selections pending an owners’ ruling, 30 Dec 2026.
