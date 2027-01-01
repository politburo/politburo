# How does a returning conversation recognise its own listener? (#736)

Released CLIs reject extra listener fields, so append a fingerprint of the random run id, harness variable and valid conversation id to the opaque run id. This keeps the file readable in both directions without printing the conversation id or treating it as a credential. After the existing local checks, a match lets the caller keep one listener without rebinding, while a missing or different identity leaves the refusal in place.

Decided by the owners in #736, 1 Jan 2027 UTC.
