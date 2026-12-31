# Which operation handed over the mail? (#651)

Keep the operation the control plane witnessed. A [read-only GET](601-browser-receipt.md) can show a body without a handover. Each of these POSTs can therefore be the first handover.

- `reply` answers one source delivery. The caller can post a reply directly.
- `choose` selects one incoming message. The POST records receipt and redirects to a separate GET.
- `mark_received` applies to each new delivery the viewer submitted from the displayed page. Retrying one failed item still marks it received.

None of these operations returns a message body as [fetch does](../../packages/core/src/mailbox/mailbox.ts). Even the bulk action works from submitted ids. A receive would page through notices after a cursor and could include later arrivals. Report-in gives waiting mail to a session as it starts.

Read all three routes together in `DeliveryHandedOver` version 2 so the two [web actions](../design/web-view.md#opening-mail) need no further version after replies. Keep the version 1 routes and any generation exactly as recorded. Only a separate `ReceiptAcked` records receipt.

Decided by the lead, 31 Dec 2026.
