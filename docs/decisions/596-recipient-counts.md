# When does a recipient see the count? (#596)

A client opts in with `politburo-multicast: reads`. Once the mailbox check allows a notice or fetch, the server reads the [original count](592-multicast-counts.md) by message id. It adds only a positive `otherRecipients` to the answer, keeping other recipients private and older clients’ answers unchanged. The [held receive](../design/multicast.md#8-how-does-a-client-see-it) keeps the choice on the request so two callers waiting on one mailbox can ask differently.

Decided by builders-1, 31 Dec 2026.
