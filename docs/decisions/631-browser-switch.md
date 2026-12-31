# What happens to the previous sign-in? (#631)

Replace only the session proved by this browser’s cookie, in the transaction that redeems the link. A failed Continue leaves the old session intact. Send `Clear-Site-Data: "storage"` on success to clear drafts, which requires a dedicated origin because it clears other site storage too.

Decided by the builders for #631 part 2, 31 Dec 2026.
