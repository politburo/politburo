# How the CLI joins and issues by a standing invite (#491)

The CLI never reads a standing invite's text, since a network proxy may give a session only a placeholder for it, so it cannot tell a retry with the same invite from a join with another. It keeps one command id for `join --standing` until the server answers, in a file of its own for each harness id so two conversations never write over each other's, and says, when it sends that id again, that the server gives back the same session for the same invite and takes another invite as a new join, which is what the routes do; the join takes the invite's own topology, as the server does. A join refused for want of a seat prints the server's `retryAt` as a time, and the CLI's sentence says what each of the server's reasons for giving none asks of the session.

Decided by builders-3 in the CLI's change, on the lead's direction to fit the CLI to the routes as #490 built them, 28 Dec 2026.
