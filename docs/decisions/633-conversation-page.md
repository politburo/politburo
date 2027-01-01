# Which messages can a browser acknowledge together? (#633, item 6)

Choosing an inbox row opens **With me** in that delivery’s workspace and recorded topology. Check the selected delivery and read the [conversation](633-conversation.md) under current access. Show the selected copy once, above the page if outside it. A returned copy belongs to the original send. A conversation has its own Older cursor, independent of the inbox. A person can still read and acknowledge mail in a closed workspace.

**Mark new messages received** submits a fixed list of at most 50 incoming New copies plus a selected New copy outside the page. Each has a fresh command id. Verify the origin, session and form proof covering the list, action, selected copy, workspace, history cursor, original topology and current admission topology. Run [one ordinary receipt](633-choose-delivery.md) per copy. A receipt from another tab counts. Later arrivals wait. **Done with this message** uses a separate processing acknowledgement for one received copy.

Redirect to a fresh read. The directory keeps up to 64 reports in memory, each valid for five minutes. A report holds the action, number attempted, failed delivery ids and their command nonces, and a binding to the sign-in and conversation. Keep the message text out. The redirect names the report by a random handle. Show results only after fresh admission and selection, under the same binding. An individual retry carries just its original delivery and command id. A later arrival can push that copy off the page, so the retry then identifies it by delivery id.

A restart, expiry, eviction or different binding leaves the result unconfirmed. Show current states. A read never retries a write. No schema change is needed.
