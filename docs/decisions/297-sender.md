# Which deliveries show a collection deadline in the whole message? (#297)

For the [original sender](597-sender-view.md), `fetch_sent` includes `collectBy` only on a waiting delivery when the request says it reads the charter header. Use the delivery already loaded for its state so a receipt or return removes the deadline from this view without a further query and older clients receive their original fields.

Decided by the team lead, 31 Dec 2026.
