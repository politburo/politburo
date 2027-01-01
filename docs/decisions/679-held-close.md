# When should the workspace answer a held socket’s close? (#679)

Answer the Worker’s close frame even when the hibernatable socket already says `CLOSING`. In a local Workers run the object saw that state on both timeout and notice, and checking for `OPEN` left the Worker waiting for the reply. The [held receive](../design/runtime-and-deployment.md) still makes its final ask without waiting for the close handshake.

Decided by builders-pool.paprika-minnow, 1 Jan 2027.
