# Where do browser credentials live? (#631)

Add the four Better Auth tables to the directory in step 7 of its existing schema. One storage transaction now covers the directory lookup, link consumption and session creation. A failed insert rolls back consumption. There is no new Durable Object class.

Step 7 gives every active person a user with their existing id. Removed people get none. Existing tokens keep their generation. Later additions create the user in the transaction that adds the person. The first authenticated owner request inserts one user under a separate key derived from the configured owner id. Concurrent requests find that same user.

Deploy this change on its own. Every directory open checks the recorded steps, so the first open that commits step 7 sets the rollback floor even with public sign-in closed. An older server refuses the directory. Fix forward.

Decided by the lead with the owners’ approval, 31 Dec 2026.
