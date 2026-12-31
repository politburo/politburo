# What happens to the previous sign-in? (#631)

Verify the browser's existing cookie before redeeming the new link. Delete that session only on success, in the same transaction that creates its replacement. A failed Continue leaves it alone. Other browsers keep their own sessions.

Send `Clear-Site-Data: "storage"` on the redirect to clear drafts on this origin. Use a dedicated origin because this also clears unrelated site storage. There are no live browser connections yet. When live updates arrive they must close with the old session.

Decided for #631 part 2, 31 Dec 2026.
