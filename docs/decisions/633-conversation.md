# How can a person read both sides of With me? (#633, step 2)

The [owners agreed](https://github.com/politburo/politburo/issues/633#issuecomment-8269607071) on 1 Jan 2027 to index only a person’s sends by sender and log sequence. This costs one extra row per personal send regardless of audience size. The inbox already holds incoming copies and delivery outcomes.

Workspace step 33 builds the index in one transaction on opening. In one local Workers pool run, 100,000 synthetic events including 50,000 personal sends took 81 ms, with 150,515 rows read and 50,003 written including the ledger. Other requests wait. There is no quota probe. On failure the whole step rolls back and the next opening retries. Deploy this change alone and fix forward. The preceding release refuses a workspace at step 33.

Keep the sender paths in every version of `MessageStored` in sync with the index and [the read](../design/web-view.md). SQLite applies the predicate to stored JSON before any upcast.
